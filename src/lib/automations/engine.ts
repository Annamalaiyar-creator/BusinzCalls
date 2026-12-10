import type {
  Automation,
  AutomationLogStepResult,
  AutomationStep,
  AutomationTriggerType,
  ConditionStepConfig,
  KeywordMatchTriggerConfig,
  InteractiveReplyTriggerConfig,
  TagTriggerConfig,
  SendMessageStepConfig,
  SendButtonsStepConfig,
  SendListStepConfig,
  SendTemplateStepConfig,
  SendWebhookStepConfig,
  TagStepConfig,
  UpdateContactFieldStepConfig,
  WaitStepConfig,
  CreateDealStepConfig,
  AssignConversationStepConfig,
} from '@/types';
import type { QueryResultRow } from 'pg';
import { query } from '@/lib/db/pool';
import { runWithTenantContext } from '@/lib/db/tenant-query';

function runTenantQuery<T extends QueryResultRow = QueryResultRow>(
  accountId: string,
  sql: string,
  params: unknown[]
) {
  return runWithTenantContext(accountId, (q) => q<T>(sql, params));
}
import { addContactTagIfAbsent } from '@/lib/contacts/tag-write';
import {
  MAX_TAG_CHAIN_DEPTH,
  getTagChainDepth,
} from '@/lib/contacts/tag-chain';
import {
  engineSendText,
  engineSendTemplate,
  engineSendInteractive,
} from './meta-send';
import { validateInteractivePayload } from '@/lib/whatsapp/interactive';
import { isDeliverableUrl } from '@/lib/webhooks/ssrf';
import { getT } from '@/lib/i18n/translate';
import { isWithinTimeWindow } from './time-of-day';

/** Step errors land in automation_logs and are shown on the logs page. */
const tErr = getT('LibErrors.engine');

// ------------------------------------------------------------
// Public API
// ------------------------------------------------------------

export interface AutomationContext {
  /** Raw message text, for keyword_match + message_content conditions. */
  message_text?: string;
  /** Conversation the event belongs to, if any. */
  conversation_id?: string;
  /** Arbitrary variables accumulated during execution. */
  vars?: Record<string, unknown>;
  /** The tag id that was added, for tag_added trigger. */
  tag_id?: string;
  /** Agent the conversation was assigned to, for conversation_assigned. */
  agent_id?: string;
  /** Button / list-row id the customer tapped, for interactive_reply. */
  interactive_reply_id?: string;
}

export interface DispatchInput {
  /** Account-level tenancy key. Drives the lookup of which active
   *  automations to fire — `automations.account_id` is the tenant
   *  isolation after migration 017. Replaces the previous `userId`
   *  field; the per-automation user_id is read off each row when
   *  needed (sender identity for outbound messages, log audit). */
  accountId: string;
  triggerType: AutomationTriggerType;
  contactId?: string | null;
  context?: AutomationContext;
}

/**
 * Fire all active automations matching the given trigger for an
 * account.
 *
 * Must never throw — callers use fire-and-forget from the webhook.
 * All errors are caught and logged; per-automation failures are
 * recorded into automation_logs with status='failed'.
 */
export async function runAutomationsForTrigger(
  input: DispatchInput
): Promise<void> {
  try {
    if (input.contactId) {
      try {
        const { rows: ownedRows } = await query<{ id: string }>(
          `SELECT id FROM public.contacts WHERE id = $1 AND account_id = $2 LIMIT 1`,
          [input.contactId, input.accountId]
        );
        if (ownedRows.length === 0) {
          console.warn(
            '[automations] contact not in account, refusing dispatch',
            input.contactId
          );
          return;
        }
      } catch (ownErr) {
        console.error('[automations] contact ownership check failed:', ownErr);
        return;
      }
    }

    if (input.context?.conversation_id) {
      try {
        const { rows: convRows } = await query<{ id: string }>(
          `SELECT id FROM public.conversations WHERE id = $1 AND account_id = $2 LIMIT 1`,
          [input.context.conversation_id, input.accountId]
        );
        if (convRows.length === 0) {
          console.warn(
            '[automations] conversation not in account, refusing dispatch',
            input.context.conversation_id
          );
          return;
        }
      } catch (convErr) {
        console.error(
          '[automations] conversation ownership check failed:',
          convErr
        );
        return;
      }
    }

    let automations: Automation[];
    try {
      const res = await query<Automation>(
        `SELECT * FROM public.automations
         WHERE account_id = $1 AND trigger_type = $2 AND is_active = true`,
        [input.accountId, input.triggerType]
      );
      automations = res.rows;
    } catch (error) {
      console.error('[automations] fetch failed:', error);
      return;
    }
    if (automations.length === 0) return;

    for (const automation of automations) {
      if (!triggerMatches(automation, input.context)) continue;
      try {
        await executeAutomation(automation, input);
      } catch (err) {
        console.error('[automations] execute failed:', automation.id, err);
      }
    }
  } catch (err) {
    console.error('[automations] dispatch failed:', err);
  }
}

/**
 * Resume a run that was parked at a wait step. Called from the cron
 * endpoint after it grabs a due `automation_pending_executions` row.
 */
export async function resumePendingExecution(pending: {
  id: string;
  automation_id: string;
  /** Audit-only; the automation row carries account_id for tenancy. */
  user_id: string;
  /** Account-scoped lookups read from the automation row, so this
   *  field is just here to mirror the row shape and keep the cron's
   *  pass-through self-documenting. */
  account_id: string;
  contact_id: string | null;
  log_id: string | null;
  parent_step_id: string | null;
  branch: 'yes' | 'no' | null;
  next_step_position: number;
  parked_step_id?: string | null;
  context: AutomationContext;
}): Promise<void> {
  let automation: Automation | undefined;
  try {
    const res = await query<Automation>(
      `SELECT * FROM public.automations WHERE id = $1 LIMIT 1`,
      [pending.automation_id]
    );
    automation = res.rows[0];
  } catch (error) {
    console.error(
      '[automations] resume: missing automation',
      pending.automation_id,
      error
    );
    await markPending(pending.id, 'failed');
    return;
  }

  if (!automation) {
    console.error(
      '[automations] resume: missing automation',
      pending.automation_id
    );
    await markPending(pending.id, 'failed');
    return;
  }

  if (!(automation as Automation).is_active) {
    await markPending(pending.id, 'expired');
    await setLogError(pending.log_id, tErr('pausedWhileWaiting'));
    return;
  }

  try {
    const resumePoint = await resolveResumePoint(
      pending,
      pending.automation_id,
      (automation as Automation).account_id
    );
    if (!resumePoint) {
      await markPending(pending.id, 'expired');
      await setLogError(pending.log_id, tErr('stepRemovedWhileWaiting'));
      return;
    }
    await runResumed({
      automation: automation as Automation,
      contactId: pending.contact_id,
      context: pending.context ?? {},
      ...resumePoint,
      logId: pending.log_id,
      triggerEvent: 'resumed_wait',
    });
    await markPending(pending.id, 'done');
  } catch (err) {
    console.error('[automations] resume failed:', err);
    await markPending(pending.id, 'failed');
  }
}

/** How long a `wait_for_reply` step waits: WhatsApp's 24h service window. */
export const REPLY_WAIT_MS = 24 * 60 * 60 * 1000;

export interface AwaitingReplyInput {
  accountId: string;
  contactId: string;
  /** The inbound that may be the reply. Overwrites the parked run's
   *  message fields so the steps after the wait see the reply. */
  context: Pick<
    AutomationContext,
    'message_text' | 'conversation_id' | 'interactive_reply_id'
  >;
}

/**
 * Hand an inbound message to the contact's automation run that is parked
 * at a `wait_for_reply` step, if there is one.
 *
 * Returns true when a parked run took the message — the caller then
 * skips the content triggers (`new_message_received`, `keyword_match`,
 * `interactive_reply`) and AI auto-reply for it, the same way a Flow
 * consuming a message suppresses them.
 *
 * Must never throw — it runs inside the webhook's `after()` block.
 */
export async function resumeAwaitingReply(
  input: AwaitingReplyInput
): Promise<boolean> {
  let claimedId: string | null = null;
  try {
    let pending: PendingRow | undefined;
    try {
      const res = await query<PendingRow>(
        `SELECT * FROM public.automation_pending_executions
         WHERE account_id = $1 AND contact_id = $2
           AND status = 'awaiting_reply' AND run_at > now()
         ORDER BY created_at DESC
         LIMIT 1`,
        [input.accountId, input.contactId]
      );
      pending = res.rows[0];
    } catch (error) {
      console.error('[automations] awaiting-reply lookup failed:', error);
      return false;
    }
    if (!pending) return false;

    const { rows: claimRows } = await query<{ id: string }>(
      `UPDATE public.automation_pending_executions
       SET status = 'running'
       WHERE id = $1 AND status = 'awaiting_reply'
       RETURNING id`,
      [pending.id]
    );
    if (claimRows.length === 0) return false;
    claimedId = pending.id;

    const { rows: autoRows } = await query<Automation>(
      `SELECT * FROM public.automations
       WHERE id = $1 AND account_id = $2
       LIMIT 1`,
      [pending.automation_id, input.accountId]
    );
    const automation = autoRows[0];
    if (!automation || !automation.is_active) {
      // Paused or deleted while waiting: drop the wait and let the
      // message go through the normal triggers instead.
      await markPending(pending.id, 'expired');
      await setLogError(pending.log_id, tErr('pausedWhileWaitingForReply'));
      return false;
    }

    const resumePoint = await resolveResumePoint(
      pending,
      pending.automation_id,
      input.accountId
    );
    if (!resumePoint) {
      await markPending(pending.id, 'expired');
      await setLogError(pending.log_id, tErr('stepRemovedWhileWaiting'));
      return false;
    }

    await runResumed({
      automation: automation as Automation,
      contactId: pending.contact_id,
      context: {
        ...(pending.context ?? {}),
        // Always overwrite all three, so a typed reply can't inherit a
        // stale tap id from the message that started the run.
        message_text: input.context.message_text ?? '',
        conversation_id: input.context.conversation_id,
        interactive_reply_id: input.context.interactive_reply_id,
      },
      ...resumePoint,
      logId: pending.log_id,
      triggerEvent: 'resumed_reply',
    });
    await markPending(pending.id, 'done');
    return true;
  } catch (err) {
    console.error('[automations] awaiting-reply resume failed:', err);
    if (claimedId) {
      // The message was already taken by the claim; report it consumed so
      // it doesn't ALSO fan out to other automations.
      await markPending(claimedId, 'failed').catch(() => {});
      return true;
    }
    return false;
  }
}

/**
 * Close out `wait_for_reply` runs whose 24h deadline passed with no
 * reply. Called from the automations cron. Nothing is sent to the
 * customer; the log stays `partial` with an explanatory error_message.
 * Returns how many runs expired.
 */
export async function expireAwaitingReplies(
  now: Date = new Date()
): Promise<number> {
  let rows: Array<{ id: string; log_id: string | null }>;
  try {
    const res = await query<{ id: string; log_id: string | null }>(
      `UPDATE public.automation_pending_executions
       SET status = 'expired'
       WHERE status = 'awaiting_reply' AND run_at <= $1
       RETURNING id, log_id`,
      [now.toISOString()]
    );
    rows = res.rows;
  } catch (error) {
    console.error('[automations] expire awaiting replies failed:', error);
    return 0;
  }
  for (const row of rows) {
    await setLogError(row.log_id, tErr('noReplyWithin24h'));
  }
  return rows.length;
}

interface PendingRow {
  id: string;
  automation_id: string;
  contact_id: string | null;
  log_id: string | null;
  parent_step_id: string | null;
  branch: 'yes' | 'no' | null;
  next_step_position: number;
  parked_step_id?: string | null;
  context: AutomationContext | null;
}

type ResumePoint = Pick<
  ExecuteArgs,
  'parentStepId' | 'branch' | 'startPosition'
>;

async function resolveResumePoint(
  pending: Pick<
    PendingRow,
    'parent_step_id' | 'branch' | 'next_step_position' | 'parked_step_id'
  >,
  automationId: string,
  accountId: string
): Promise<ResumePoint | null> {
  if (pending.parked_step_id) {
    const { rows } = await runTenantQuery<
      Pick<AutomationStep, 'parent_step_id' | 'branch' | 'position'>
    >(
      accountId,
      `SELECT id, parent_step_id, branch, position
       FROM public.automation_steps
       WHERE id = $1 AND automation_id = $2
       LIMIT 1`,
      [pending.parked_step_id, automationId]
    );
    const step = rows[0];
    if (!step) return null;
    return {
      parentStepId: step.parent_step_id ?? null,
      branch: step.parent_step_id ? (step.branch ?? 'yes') : null,
      startPosition: step.position + 1,
    };
  }
  if (pending.branch !== null && pending.parent_step_id === null) return null;
  return {
    parentStepId: pending.parent_step_id,
    branch: pending.branch,
    startPosition: pending.next_step_position,
  };
}

export const STALLED_CLAIM_MS = 15 * 60 * 1000;

export async function claimPendingExecution(
  id: string,
  now: Date = new Date()
): Promise<boolean> {
  const { rows } = await query<{ id: string }>(
    `UPDATE public.automation_pending_executions
     SET status = 'running', claimed_at = $2
     WHERE id = $1 AND status = 'pending'
     RETURNING id`,
    [id, now.toISOString()]
  );
  return rows.length > 0;
}

export async function requeueStalledExecutions(
  now: Date = new Date()
): Promise<number> {
  try {
    const { rows } = await query<{ id: string }>(
      `UPDATE public.automation_pending_executions
       SET status = 'pending', claimed_at = NULL
       WHERE status = 'running' AND claimed_at < $1
       RETURNING id`,
      [new Date(now.getTime() - STALLED_CLAIM_MS).toISOString()]
    );
    return rows.length;
  } catch (error) {
    console.error('[automations] requeue stalled executions failed:', error);
    return 0;
  }
}

async function executeAutomation(automation: Automation, input: DispatchInput) {
  let log: { id: string } | undefined;
  try {
    const res = await query<{ id: string }>(
      `INSERT INTO public.automation_logs (
         automation_id, account_id, user_id, contact_id,
         trigger_event, steps_executed, status
       ) VALUES ($1, $2, $3, $4, $5, '[]'::jsonb, 'failed')
       RETURNING id`,
      [
        automation.id,
        automation.account_id,
        automation.user_id,
        input.contactId ?? null,
        input.triggerType,
      ]
    );
    log = res.rows[0];
  } catch (logErr) {
    console.error('[automations] cannot create log:', logErr);
    return;
  }

  if (!log) return;

  await executeStepsFrom({
    automation,
    contactId: input.contactId ?? null,
    context: input.context ?? {},
    parentStepId: null,
    branch: null,
    startPosition: 0,
    logId: log.id,
    triggerEvent: input.triggerType,
  });

  try {
    await query(
      `UPDATE public.automations
       SET execution_count = execution_count + 1,
           last_executed_at = now()
       WHERE id = $1`,
      [automation.id]
    );
  } catch (rpcErr) {
    console.error('[automations] increment counter failed:', rpcErr);
  }
}

interface ExecuteArgs {
  automation: Automation;
  contactId: string | null;
  context: AutomationContext;
  parentStepId: string | null;
  branch: 'yes' | 'no' | null;
  startPosition: number;
  logId: string | null;
  triggerEvent: string;
}

/**
 * How a scope ended. `suspended` means a `wait` / `wait_for_reply` step
 * parked the run: every enclosing scope must stop too, or the steps
 * after a condition would run before the branch's own remaining steps.
 */
type ScopeOutcome = 'completed' | 'suspended' | 'failed';

async function executeStepsFrom(args: ExecuteArgs): Promise<ScopeOutcome> {
  let steps: AutomationStep[];
  try {
    const res =
      args.parentStepId === null
        ? await runTenantQuery<AutomationStep>(
            args.automation.account_id,
            `SELECT * FROM public.automation_steps
             WHERE automation_id = $1 AND position >= $2 AND parent_step_id IS NULL
             ORDER BY position ASC`,
            [args.automation.id, args.startPosition]
          )
        : await runTenantQuery<AutomationStep>(
            args.automation.account_id,
            `SELECT * FROM public.automation_steps
             WHERE automation_id = $1 AND position >= $2 AND parent_step_id = $3 AND branch = $4
             ORDER BY position ASC`,
            [
              args.automation.id,
              args.startPosition,
              args.parentStepId,
              args.branch ?? 'yes',
            ]
          );
    steps = res.rows;
  } catch (stepsErr) {
    await finalizeLog(
      args.logId,
      'failed',
      stepsErr instanceof Error ? stepsErr.message : String(stepsErr)
    );
    return 'failed';
  }
  if (steps.length === 0) {
    if (args.parentStepId === null && args.logId) {
      await finalizeLog(args.logId, 'success', null);
    }
    return 'completed';
  }

  const results: AutomationLogStepResult[] = [];
  let status: 'success' | 'partial' | 'failed' = 'success';
  let errorMessage: string | null = null;

  for (const step of steps) {
    if (step.step_type === 'wait') {
      const cfg = step.step_config as WaitStepConfig;
      const ms = waitMs(cfg);
      try {
        await query(
          `INSERT INTO public.automation_pending_executions (
             automation_id, account_id, user_id, contact_id, log_id,
             parent_step_id, branch, next_step_position, parked_step_id,
             context, run_at, status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, 'pending')`,
          [
            args.automation.id,
            args.automation.account_id,
            args.automation.user_id,
            args.contactId,
            args.logId,
            args.parentStepId,
            args.branch,
            step.position + 1,
            step.id,
            JSON.stringify(args.context ?? {}),
            new Date(Date.now() + ms).toISOString(),
          ]
        );
      } catch (waitErr) {
        errorMessage = tErr('scheduleWaitFailed', {
          message: waitErr instanceof Error ? waitErr.message : String(waitErr),
        });
        results.push({
          step_id: step.id,
          step_type: step.step_type,
          status: 'failed',
          detail: errorMessage,
        });
        status = 'failed';
        break;
      }
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'success',
        detail: `waiting ${cfg.amount} ${cfg.unit}`,
      });
      return suspend(args, results, errorMessage);
    }

    try {
      if (step.step_type === 'condition') {
        const cfg = step.step_config as ConditionStepConfig;
        const taken = await evaluateCondition(cfg, args);
        results.push({
          step_id: step.id,
          step_type: 'condition',
          status: 'success',
          detail: `branch=${taken ? 'yes' : 'no'}`,
        });
        // Recurse into the chosen branch at position 0 (children use their
        // own ordering within the branch scope).
        const branchOutcome = await executeStepsFrom({
          ...args,
          parentStepId: step.id,
          branch: taken ? 'yes' : 'no',
          startPosition: 0,
          logId: args.logId,
        });
        // The branch parked: stop here too. The steps after this
        // condition run when the branch resumes and climbs back out
        // (see runResumed).
        if (branchOutcome === 'suspended') {
          return suspend(args, results, errorMessage);
        }
        if (branchOutcome === 'failed') {
          status = 'failed';
          break;
        }
        continue;
      }

      const detail = await runStep(step, args);
      if (waitsForReply(step)) {
        await parkForReply(step, args);
        results.push({
          step_id: step.id,
          step_type: step.step_type,
          status: 'success',
          detail: `${detail}; waiting for reply`,
        });
        return suspend(args, results, errorMessage);
      }
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'success',
        detail,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'failed',
        detail: msg,
      });
      status = 'failed';
      errorMessage = msg;
      break;
    }
  }

  if (args.parentStepId === null) {
    await appendResults(args.logId, results, status, errorMessage);
  } else {
    // Nested branch — just append results; parent scope decides final status.
    await appendResults(args.logId, results, null, errorMessage);
  }
  return status === 'failed' ? 'failed' : 'completed';
}

/** Record a parked scope's results and report the suspension upward. */
async function suspend(
  args: ExecuteArgs,
  results: AutomationLogStepResult[],
  errorMessage: string | null
): Promise<ScopeOutcome> {
  // Only the outermost scope owns the log status (same rule as below).
  await appendResults(
    args.logId,
    results,
    args.parentStepId === null ? 'partial' : null,
    errorMessage
  );
  return 'suspended';
}

/**
 * Continue a parked run, then climb out of every enclosing condition
 * branch. A run can park inside a branch; once that branch's remaining
 * steps finish, execution has to carry on after the condition that owns
 * it, in the condition's own scope, all the way back to the root.
 */
async function runResumed(args: ExecuteArgs): Promise<void> {
  let outcome = await executeStepsFrom(args);
  let owner = args.parentStepId;

  while (outcome === 'completed' && owner !== null) {
    const { rows: condRows } = await runTenantQuery<
      Pick<AutomationStep, 'parent_step_id' | 'branch' | 'position'>
    >(
      args.automation.account_id,
      `SELECT parent_step_id, branch, position
       FROM public.automation_steps
       WHERE id = $1 AND automation_id = $2
       LIMIT 1`,
      [owner, args.automation.id]
    );
    const c = condRows[0];
    if (!c) {
      await setLogStatus(args.logId, 'success');
      return;
    }
    owner = c.parent_step_id ?? null;
    outcome = await executeStepsFrom({
      ...args,
      parentStepId: owner,
      branch: c.branch ?? null,
      startPosition: c.position + 1,
    });
  }

  if (outcome === 'failed' && owner !== null) {
    await setLogStatus(args.logId, 'failed');
  }
}

function waitsForReply(step: AutomationStep): boolean {
  if (step.step_type !== 'send_buttons' && step.step_type !== 'send_list')
    return false;
  return (step.step_config as SendButtonsStepConfig).wait_for_reply === true;
}

/**
 * Park the run after an interactive send until the contact replies.
 * The newest menu wins: any other run already waiting on this contact
 * is superseded, so a reply can never resume a stale menu.
 */
async function parkForReply(
  step: AutomationStep,
  args: ExecuteArgs
): Promise<void> {
  if (!args.contactId)
    throw new Error(tErr('needsContact', { step: step.step_type }));
  try {
    await query(
      `UPDATE public.automation_pending_executions
       SET status = 'superseded'
       WHERE account_id = $1 AND contact_id = $2 AND status = 'awaiting_reply'`,
      [args.automation.account_id, args.contactId]
    );
    await query(
      `INSERT INTO public.automation_pending_executions (
         automation_id, account_id, user_id, contact_id, log_id,
         parent_step_id, branch, next_step_position, parked_step_id,
         context, run_at, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, 'awaiting_reply')`,
      [
        args.automation.id,
        args.automation.account_id,
        args.automation.user_id,
        args.contactId,
        args.logId,
        args.parentStepId,
        args.branch,
        step.position + 1,
        step.id,
        JSON.stringify(args.context ?? {}),
        new Date(Date.now() + REPLY_WAIT_MS).toISOString(),
      ]
    );
  } catch (err) {
    throw new Error(
      tErr('parkForReplyFailed', {
        message: err instanceof Error ? err.message : String(err),
      })
    );
  }
}

async function runStep(
  step: AutomationStep,
  args: ExecuteArgs
): Promise<string> {

  switch (step.step_type) {
    case 'send_message': {
      const cfg = step.step_config as SendMessageStepConfig;
      if (!args.contactId)
        throw new Error(tErr('needsContact', { step: 'send_message' }));
      const text = interpolate(cfg.text, args);
      if (!text.trim()) throw new Error(tErr('emptyText'));
      const conversationId = await resolveConversationId(args);
      const { whatsapp_message_id } = await engineSendText({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        text,
      });
      return `sent via Meta (${whatsapp_message_id})`;
    }

    case 'send_buttons':
    case 'send_list': {
      const payload = step.step_config as
        SendButtonsStepConfig | SendListStepConfig;
      if (!args.contactId)
        throw new Error(tErr('needsContact', { step: step.step_type }));
      // Validate against Meta's limits before the network call so a bad
      // payload surfaces as a clear failed-step detail rather than a raw
      // Meta 400 mid-conversation.
      const check = validateInteractivePayload(payload);
      if (!check.ok) throw new Error(check.error);
      const conversationId = await resolveConversationId(args);
      const { whatsapp_message_id } = await engineSendInteractive({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        payload,
      });
      return `interactive sent via Meta (${whatsapp_message_id})`;
    }

    case 'send_template': {
      const cfg = step.step_config as SendTemplateStepConfig;
      if (!args.contactId)
        throw new Error(tErr('needsContact', { step: 'send_template' }));
      if (!cfg.template_name) throw new Error(tErr('needsTemplateName'));
      const conversationId = await resolveConversationId(args);
      // Meta templates use positional {{1}}, {{2}}, … placeholders, so
      // we MUST emit params in strict numeric order. Lexicographic sort
      // of "1", "2", …, "10" yields "1", "10", "2", … which silently
      // scrambles every template with ≥10 variables.
      const params = cfg.variables
        ? Object.keys(cfg.variables)
            .sort((a, b) => {
              const na = Number(a);
              const nb = Number(b);
              const aNum = Number.isFinite(na);
              const bNum = Number.isFinite(nb);
              if (aNum && bNum) return na - nb;
              if (aNum) return -1;
              if (bNum) return 1;
              return a.localeCompare(b);
            })
            .map((k) => String(cfg.variables![k]))
        : [];
      const { whatsapp_message_id } = await engineSendTemplate({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        templateName: cfg.template_name,
        language: cfg.language,
        params,
      });
      return `template sent via Meta (${whatsapp_message_id})`;
    }

    case 'add_tag': {
      const cfg = step.step_config as TagStepConfig;
      if (!args.contactId || !cfg.tag_id)
        throw new Error(tErr('needsContactAndTag', { step: 'add_tag' }));
      const added = await addContactTagIfAbsent({
        accountId: args.automation.account_id,
        contactId: args.contactId,
        tagId: cfg.tag_id,
      });
      if (!added) return `tag ${cfg.tag_id} already present`;

      const depth = getTagChainDepth(args.context);
      if (depth >= MAX_TAG_CHAIN_DEPTH) {
        console.warn('[automations] tag_added chain depth limit reached', {
          automationId: args.automation.id,
          contactId: args.contactId,
          tagId: cfg.tag_id,
          depth,
        });
        return `tag ${cfg.tag_id} added; tag_added dispatch skipped at depth ${depth}`;
      }

      await runAutomationsForTrigger({
        accountId: args.automation.account_id,
        triggerType: 'tag_added',
        contactId: args.contactId,
        context: {
          ...args.context,
          tag_id: cfg.tag_id,
          vars: {
            ...(args.context.vars ?? {}),
            _tag_chain_depth: depth + 1,
          },
        },
      });
      return `tag ${cfg.tag_id} added and tag_added dispatched`;
    }

    case 'remove_tag': {
      const cfg = step.step_config as TagStepConfig;
      if (!args.contactId || !cfg.tag_id)
        throw new Error(tErr('needsContactAndTag', { step: 'remove_tag' }));
      await runTenantQuery(
        args.automation.account_id,
        `DELETE FROM public.contact_tags WHERE contact_id = $1 AND tag_id = $2`,
        [args.contactId, cfg.tag_id]
      );
      return `tag ${cfg.tag_id} removed`;
    }

    case 'assign_conversation': {
      const cfg = step.step_config as AssignConversationStepConfig;
      if (!args.contactId)
        throw new Error(tErr('needsContact', { step: 'assign_conversation' }));
      let agentId = cfg.agent_id;
      if (cfg.mode === 'round_robin') {
        const { rows: profiles } = await query<{ user_id: string }>(
          `SELECT user_id FROM public.profiles WHERE account_id = $1 LIMIT 1`,
          [args.automation.account_id]
        );
        agentId = profiles[0]?.user_id;
      }
      if (!agentId) return 'no agent resolved';
      const targetConvId = await resolveConversationId(args);
      await query(
        `UPDATE public.conversations
         SET assigned_agent_id = $1, updated_at = now()
         WHERE id = $2 AND account_id = $3`,
        [agentId, targetConvId, args.automation.account_id]
      );
      return `assigned to ${agentId}`;
    }

    case 'update_contact_field': {
      const cfg = step.step_config as UpdateContactFieldStepConfig;
      if (!args.contactId)
        throw new Error(tErr('needsContact', { step: 'update_contact_field' }));
      const value = interpolate(cfg.value, args);

      if (cfg.field.startsWith('custom:')) {
        const customFieldId = cfg.field.slice('custom:'.length);
        if (!customFieldId) {
          return `field ${cfg.field} not writable from automations`;
        }
        const { rows: fieldRows } = await query<{ id: string }>(
          `SELECT id FROM public.custom_fields WHERE id = $1 AND account_id = $2 LIMIT 1`,
          [customFieldId, args.automation.account_id]
        );
        if (fieldRows.length === 0) {
          return `field ${cfg.field} not writable from automations`;
        }
        await query(
          `INSERT INTO public.contact_custom_values (contact_id, custom_field_id, value)
           VALUES ($1, $2, $3)
           ON CONFLICT (contact_id, custom_field_id)
           DO UPDATE SET value = EXCLUDED.value`,
          [args.contactId, customFieldId, value]
        );
        return `custom field updated`;
      }

      const allowed = new Set(['name', 'email', 'company']);
      if (!allowed.has(cfg.field)) {
        return `field ${cfg.field} not writable from automations`;
      }
      await query(
        `UPDATE public.contacts
         SET ${cfg.field} = $1, updated_at = now()
         WHERE id = $2 AND account_id = $3`,
        [value, args.contactId, args.automation.account_id]
      );
      return `${cfg.field} updated`;
    }

    case 'create_deal': {
      const cfg = step.step_config as CreateDealStepConfig;
      if (!cfg.pipeline_id || !cfg.stage_id)
        throw new Error(tErr('needsPipelineStage'));
      const { rows: acctRows } = await query<{ default_currency: string }>(
        `SELECT default_currency FROM public.accounts WHERE id = $1 LIMIT 1`,
        [args.automation.account_id]
      );
      await query(
        `INSERT INTO public.deals (
           account_id, user_id, pipeline_id, stage_id, contact_id,
           title, value, currency, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open')`,
        [
          args.automation.account_id,
          args.automation.user_id,
          cfg.pipeline_id,
          cfg.stage_id,
          args.contactId,
          interpolate(cfg.title, args),
          cfg.value ?? 0,
          acctRows[0]?.default_currency ?? 'USD',
        ]
      );
      return 'deal created';
    }

    case 'send_webhook': {
      const cfg = step.step_config as SendWebhookStepConfig;
      if (!cfg.url) throw new Error(tErr('needsUrl'));
      // SSRF guard: the URL and headers are account-controlled and the
      // server makes the request, so refuse any destination that resolves
      // to a private / loopback / link-local / reserved address. Mirrors
      // the webhook_endpoints delivery path (see lib/webhooks/deliver.ts).
      if (!(await isDeliverableUrl(cfg.url))) {
        throw new Error(tErr('destinationNotAllowed'));
      }
      const body = cfg.body_template
        ? interpolate(cfg.body_template, args)
        : JSON.stringify(args.context);
      const res = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cfg.headers ?? {}) },
        body,
        // Do NOT follow redirects — a public URL could 3xx-bounce to an
        // internal address, defeating the guard above. Bound the request
        // so a hung/slow internal host can't tie up the runner.
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok)
        throw new Error(tErr('webhookStatus', { status: String(res.status) }));
      return `webhook ${res.status}`;
    }

    case 'close_conversation': {
      if (!args.contactId && !args.context.conversation_id)
        throw new Error(tErr('needsContact', { step: 'close_conversation' }));
      const targetConvId = await resolveConversationId(args);
      await query(
        `UPDATE public.conversations
         SET status = 'closed', closed_at = now(), updated_at = now()
         WHERE id = $1 AND account_id = $2`,
        [targetConvId, args.automation.account_id]
      );
      return 'conversation closed';
    }

    default:
      return `unknown step: ${step.step_type}`;
  }
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

/**
 * Pick the conversation a send-type step should use. Prefer the id the
 * webhook handed us (it's the one that just got the inbound message);
 * fall back to the contact's conversation for resumed/wait paths and
 * manual engine POSTs. Throws if none exists — send steps have
 * no meaningful target without a conversation.
 */
async function resolveConversationId(args: ExecuteArgs): Promise<string> {
  const automationWaId =
    (args.automation as { whatsapp_config_id?: string | null })
      .whatsapp_config_id ?? null;
  const rawCtxWaId = (args.context as { whatsapp_config_id?: unknown })
    .whatsapp_config_id;
  const ctxWaId =
    typeof rawCtxWaId === 'string' && rawCtxWaId ? rawCtxWaId : null;
  const scopedWaId = automationWaId ?? ctxWaId;

  const fromCtx = args.context.conversation_id;
  if (fromCtx) {
    let rows: Array<{ id: string; whatsapp_config_id?: string | null }>;
    try {
      const res = await query<{
        id: string;
        whatsapp_config_id?: string | null;
      }>(
        `SELECT id, whatsapp_config_id FROM public.conversations WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [fromCtx, args.automation.account_id]
      );
      rows = res.rows;
    } catch (error) {
      throw new Error(
        getT('LibErrors.send')('conversationLookupFailed', {
          message: error instanceof Error ? error.message : String(error),
        })
      );
    }
    if (rows.length === 0) throw new Error(tErr('conversationNotInAccount'));
    if (
      automationWaId &&
      rows[0].whatsapp_config_id &&
      rows[0].whatsapp_config_id !== automationWaId
    ) {
      throw new Error(tErr('conversationNotInAccount'));
    }
    return rows[0].id;
  }
  if (!args.contactId) throw new Error(tErr('noContactForConversation'));
  let rows: Array<{ id: string }>;
  try {
    const res = scopedWaId
      ? await query<{ id: string }>(
          `SELECT id FROM public.conversations
           WHERE account_id = $1 AND contact_id = $2 AND whatsapp_config_id = $3
           ORDER BY created_at ASC
           LIMIT 1`,
          [args.automation.account_id, args.contactId, scopedWaId]
        )
      : await query<{ id: string }>(
          `SELECT id FROM public.conversations
           WHERE account_id = $1 AND contact_id = $2
           ORDER BY created_at ASC
           LIMIT 2`,
          [args.automation.account_id, args.contactId]
        );
    rows = res.rows;
  } catch (error) {
    throw new Error(
      getT('LibErrors.send')('conversationLookupFailed', {
        message: error instanceof Error ? error.message : String(error),
      })
    );
  }
  if (rows.length === 0) {
    throw new Error(
      tErr(
        args.triggerEvent === 'tag_added'
          ? 'tagAddedNoConversation'
          : 'noConversation'
      )
    );
  }
  if (!scopedWaId && rows.length > 1) {
    throw new Error(
      'Ambiguous conversation target: contact has conversations on multiple WhatsApp numbers and no conversation_id or whatsapp_config_id was specified.'
    );
  }
  return rows[0].id;
}

/** Letter, digit or underscore in any script — the "inside a word" test. */
const WORD_CHAR = '[\\p{L}\\p{N}_]';

/**
 * Whole-word keyword test, behind `match_type: 'word'` (issue #409 — a
 * one-letter keyword under `contains` fires on every message containing
 * that letter, e.g. "k" on "thanks").
 *
 * Deliberately NOT `\b`, which is defined against `[A-Za-z0-9_]` and so
 * breaks two cases that matter for WhatsApp traffic:
 *
 *   - A keyword carrying punctuation: `/\bhi!\b/` demands a word character
 *     after the "!", so it never matches "say hi!".
 *   - Any non-Latin script: every character of "안녕" is a non-word
 *     character to `\b`, so `/\b안녕\b/` matches nothing at all.
 *
 * Unicode-aware lookarounds handle both. Note this really is word-based:
 * it won't find "안녕" inside "안녕하세요", because a language that doesn't
 * delimit words with spaces has no word edge there. That's what `contains`
 * is for, and it stays the default.
 *
 * Exported for direct unit testing of the escaping / boundary edges.
 */
export function matchesWholeWord(
  text: string,
  keyword: string,
  caseSensitive = false
): boolean {
  if (!keyword) return false;
  // The keyword is account-supplied free text, so metacharacters have to
  // be literal — otherwise "(" is an unterminated group and RegExp throws.
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `(?<!${WORD_CHAR})${escaped}(?!${WORD_CHAR})`,
    caseSensitive ? 'u' : 'iu'
  );
  return pattern.test(text);
}

export function triggerMatches(
  automation: Automation,
  ctx: AutomationContext | undefined
): boolean {
  if (automation.trigger_type === 'keyword_match') {
    const cfg = automation.trigger_config as KeywordMatchTriggerConfig;
    if (!cfg?.keywords || cfg.keywords.length === 0) return false;
    const text = (ctx?.message_text ?? '').toString();
    if (!text) return false;
    if (cfg.match_type === 'word') {
      return cfg.keywords.some((raw) =>
        matchesWholeWord(text, raw, cfg.case_sensitive)
      );
    }
    const haystack = cfg.case_sensitive ? text : text.toLowerCase();
    return cfg.keywords.some((raw) => {
      const k = cfg.case_sensitive ? raw : raw.toLowerCase();
      return cfg.match_type === 'exact' ? haystack === k : haystack.includes(k);
    });
  }

  // Match on the tapped button / list-row id (exact). Lets multi-step
  // menus be chained: automation A sends buttons, automation B fires on
  // the reply id and sends the next step.
  if (automation.trigger_type === 'interactive_reply') {
    const cfg = automation.trigger_config as InteractiveReplyTriggerConfig;
    const replyId = ctx?.interactive_reply_id;
    if (
      !replyId ||
      !Array.isArray(cfg?.reply_ids) ||
      cfg.reply_ids.length === 0
    ) {
      return false;
    }
    return cfg.reply_ids.includes(replyId);
  }

  if (automation.trigger_type === 'tag_added') {
    const cfg = automation.trigger_config as TagTriggerConfig;
    const tagId = ctx?.tag_id;
    return Boolean(tagId && cfg?.tag_id && cfg.tag_id === tagId);
  }

  return true;
}

async function evaluateCondition(
  cfg: ConditionStepConfig,
  args: ExecuteArgs
): Promise<boolean> {
  switch (cfg.subject) {
    case 'tag_presence': {
      if (!args.contactId || !cfg.operand) return false;
      const { rows } = await runTenantQuery<{ cnt: string }>(
        args.automation.account_id,
        `SELECT COUNT(*)::text AS cnt FROM public.contact_tags WHERE contact_id = $1 AND tag_id = $2`,
        [args.contactId, cfg.operand]
      );
      return Number(rows[0]?.cnt ?? 0) > 0;
    }
    case 'contact_field': {
      if (!args.contactId || !cfg.operand || !(cfg.value ?? '').trim())
        return false;
      const allowedFields = new Set(['phone', 'name', 'email', 'company', 'wa_username']);
      if (!allowedFields.has(cfg.operand)) return false;
      const { rows } = await query<Record<string, unknown>>(
        `SELECT ${cfg.operand} FROM public.contacts WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [args.contactId, args.automation.account_id]
      );
      const v = rows[0]?.[cfg.operand];
      return v != null && String(v) === String(cfg.value);
    }
    case 'message_content': {
      const needle = (cfg.value ?? '').trim().toLowerCase();
      if (!needle) return false;
      const text = (args.context.message_text ?? '').toString();
      return text.toLowerCase().includes(needle);
    }
    case 'time_of_day':
      return isWithinTimeWindow(cfg.operand, new Date(), cfg.timezone);
    default:
      return false;
  }
}

function waitMs(cfg: WaitStepConfig): number {
  const unitMs =
    cfg.unit === 'days'
      ? 86_400_000
      : cfg.unit === 'hours'
        ? 3_600_000
        : 60_000;
  return Math.max(1_000, cfg.amount * unitMs);
}

function interpolate(s: string, args: ExecuteArgs): string {
  return s.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
    const [ns, prop] = String(key).split('.');
    if (ns === 'message' && prop === 'text')
      return String(args.context.message_text ?? '');
    if (ns === 'vars' && prop) return String(args.context.vars?.[prop] ?? '');
    return '';
  });
}

async function appendResults(
  logId: string | null,
  newItems: AutomationLogStepResult[],
  status: 'success' | 'partial' | 'failed' | null,
  errorMessage: string | null
) {
  if (!logId) return;
  const { rows } = await query<{ steps_executed: AutomationLogStepResult[] | null }>(
    `SELECT steps_executed FROM public.automation_logs WHERE id = $1 LIMIT 1`,
    [logId]
  );
  const merged = [...(rows[0]?.steps_executed ?? []), ...newItems];
  const setClauses = ['steps_executed = $1::jsonb'];
  const values: unknown[] = [JSON.stringify(merged)];
  if (status !== null) {
    values.push(status);
    setClauses.push(`status = $${values.length}`);
  }
  if (errorMessage) {
    values.push(errorMessage);
    setClauses.push(`error_message = $${values.length}`);
  }
  values.push(logId);
  await query(
    `UPDATE public.automation_logs SET ${setClauses.join(', ')} WHERE id = $${values.length}`,
    values
  );
}

async function finalizeLog(
  logId: string | null,
  status: 'success' | 'partial' | 'failed',
  errorMessage: string | null
) {
  if (!logId) return;
  await query(
    `UPDATE public.automation_logs SET status = $1, error_message = $2 WHERE id = $3`,
    [status, errorMessage, logId]
  );
}

async function setLogStatus(
  logId: string | null,
  status: 'success' | 'partial' | 'failed'
) {
  if (!logId) return;
  await query(
    `UPDATE public.automation_logs SET status = $1 WHERE id = $2`,
    [status, logId]
  );
}

async function setLogError(logId: string | null, errorMessage: string) {
  if (!logId) return;
  await query(
    `UPDATE public.automation_logs SET error_message = $1 WHERE id = $2`,
    [errorMessage, logId]
  );
}

async function markPending(id: string, status: 'done' | 'failed' | 'expired') {
  await query(
    `UPDATE public.automation_pending_executions SET status = $1 WHERE id = $2`,
    [status, id]
  );
}
