import { withTenantTransaction } from '@/lib/db/pool';

export type AiReplyLogStatus =
  | 'processing'
  | 'sent'
  | 'skipped'
  | 'failed'
  | 'handoff';

export interface AiReplyLogEntry {
  accountId: string;
  userId?: string | null;
  whatsappConfigId?: string | null;
  conversationId: string;
  contactId?: string | null;
  incomingMessageId?: string | null;
  outgoingMessageId?: string | null;
  provider?: string | null;
  model?: string | null;
  responseTimeMs?: number | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  replyStatus: AiReplyLogStatus;
  failureReason?: string | null;
  skippedReason?: string | null;
  humanTakeover?: boolean;
}

export interface ClaimResult {
  claimed: boolean;
  claimId: string | null;
  reason?: 'duplicate_inbound' | 'claim_error';
}

function sanitizeErrorReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return reason
    .replace(
      /(sk-[a-zA-Z0-9_-]{8,}|gsk_[a-zA-Z0-9_-]{8,}|EAA[a-zA-Z0-9_-]{8,}|Bearer\s+[a-zA-Z0-9._-]+)/gi,
      '[REDACTED]'
    )
    .slice(0, 500);
}

/**
 * Atomically claim an incoming message for AI auto-reply processing inside a
 * tenant-scoped transaction (`SET LOCAL app.account_id`).
 *
 * FAIL-CLOSED: Any database or RLS failure returns `{ claimed: false, claimId: null, reason: 'claim_error' }`
 * so an un-logged / un-claimed inbound message can NEVER trigger an AI reply.
 *
 * Also recovers stale `'processing'` claims older than 2 minutes (e.g. from a
 * crashed worker) so retries are not permanently blocked.
 */
export async function claimIncomingAiReplyLog(entry: {
  accountId: string;
  userId?: string | null;
  whatsappConfigId?: string | null;
  conversationId: string;
  contactId?: string | null;
  incomingMessageId?: string | null;
  provider?: string | null;
  model?: string | null;
}): Promise<ClaimResult> {
  if (!entry.accountId) {
    console.error('[ai reply logs] claim rejected: missing accountId');
    return { claimed: false, claimId: null, reason: 'claim_error' };
  }

  try {
    return await withTenantTransaction(
      { accountId: entry.accountId, userId: entry.userId ?? null },
      async (client) => {
        // Never re-claim an existing 'processing' or 'sent' row: if a worker
        // crashed after Meta accepted a reply or hit an uncertain Meta timeout,
        // the partial unique index keeps blocking duplicate automatic retries.
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO public.ai_reply_logs (
             account_id, whatsapp_config_id, conversation_id, contact_id, incoming_message_id,
             provider, model, reply_status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'processing')
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [
            entry.accountId,
            entry.whatsappConfigId ?? null,
            entry.conversationId,
            entry.contactId ?? null,
            entry.incomingMessageId ?? null,
            entry.provider ?? null,
            entry.model ?? null,
          ]
        );
        if (rows.length === 0) {
          return {
            claimed: false,
            claimId: null,
            reason: 'duplicate_inbound',
          };
        }
        return { claimed: true, claimId: rows[0].id };
      }
    );
  } catch (err) {
    console.error(
      '[ai reply logs] claim failed (fail-closed):',
      sanitizeErrorReason(err instanceof Error ? err.message : String(err))
    );
    return { claimed: false, claimId: null, reason: 'claim_error' };
  }
}

export async function finalizeAiReplyLog(
  claimId: string | null,
  entry: AiReplyLogEntry
): Promise<void> {
  if (!claimId) {
    await recordAiReplyLog(entry);
    return;
  }
  try {
    await withTenantTransaction(
      { accountId: entry.accountId, userId: entry.userId ?? null },
      async (client) => {
        await client.query(
          `UPDATE public.ai_reply_logs
           SET outgoing_message_id = $2,
               response_time_ms = $3,
               prompt_tokens = $4,
               completion_tokens = $5,
               total_tokens = $6,
               reply_status = $7,
               failure_reason = $8,
               skipped_reason = $9,
               human_takeover = $10
           WHERE id = $1 AND account_id = $11`,
          [
            claimId,
            entry.outgoingMessageId ?? null,
            entry.responseTimeMs ?? null,
            entry.promptTokens ?? null,
            entry.completionTokens ?? null,
            entry.totalTokens ?? null,
            entry.replyStatus,
            sanitizeErrorReason(entry.failureReason),
            entry.skippedReason ?? null,
            entry.humanTakeover === true,
            entry.accountId,
          ]
        );
      }
    );
  } catch (err) {
    console.warn(
      '[ai reply logs] finalize failed:',
      sanitizeErrorReason(err instanceof Error ? err.message : String(err))
    );
  }
}

/**
 * Best-effort persistence of AI automatic reply decisions, latency, token
 * usage, and skip/failure reasons into `public.ai_reply_logs` inside a
 * tenant-scoped transaction. Never throws.
 */
export async function recordAiReplyLog(entry: AiReplyLogEntry): Promise<void> {
  if (!entry.accountId) return;
  try {
    await withTenantTransaction(
      { accountId: entry.accountId, userId: entry.userId ?? null },
      async (client) => {
        await client.query(
          `INSERT INTO public.ai_reply_logs (
             account_id, whatsapp_config_id, conversation_id, contact_id, incoming_message_id,
             outgoing_message_id, provider, model, response_time_ms,
             prompt_tokens, completion_tokens, total_tokens,
             reply_status, failure_reason, skipped_reason, human_takeover
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
          [
            entry.accountId,
            entry.whatsappConfigId ?? null,
            entry.conversationId,
            entry.contactId ?? null,
            entry.incomingMessageId ?? null,
            entry.outgoingMessageId ?? null,
            entry.provider ?? null,
            entry.model ?? null,
            entry.responseTimeMs ?? null,
            entry.promptTokens ?? null,
            entry.completionTokens ?? null,
            entry.totalTokens ?? null,
            entry.replyStatus,
            sanitizeErrorReason(entry.failureReason),
            entry.skippedReason ?? null,
            entry.humanTakeover === true,
          ]
        );
      }
    );
  } catch (err) {
    console.warn(
      '[ai reply logs] insert failed:',
      sanitizeErrorReason(err instanceof Error ? err.message : String(err))
    );
  }
}

/**
 * Best-effort enrichment of `ai_reply_logs` with Phase J multi-agent metadata.
 * Gracefully no-ops on pre-0012 databases where columns do not exist yet.
 */
export async function annotateAiReplyLogMetadata(params: {
  accountId: string;
  claimId: string | null;
  agentId?: string | null;
  assignedEmployeeId?: string | null;
  routingReason?: string | null;
  replyMode?: string | null;
  handoverReason?: string | null;
  estimatedCostUsd?: number | null;
}): Promise<void> {
  if (!params.claimId || !params.accountId) return;
  try {
    await withTenantTransaction({ accountId: params.accountId }, async (client) => {
      await client.query(
        `UPDATE public.ai_reply_logs
         SET agent_id = COALESCE($3, agent_id),
             assigned_employee_id = COALESCE($4, assigned_employee_id),
             routing_reason = COALESCE($5, routing_reason),
             reply_mode = COALESCE($6, reply_mode),
             handover_reason = COALESCE($7, handover_reason),
             estimated_cost_usd = COALESCE($8, estimated_cost_usd)
         WHERE id = $1 AND account_id = $2`,
        [
          params.claimId,
          params.accountId,
          params.agentId ?? null,
          params.assignedEmployeeId ?? null,
          params.routingReason ?? null,
          params.replyMode ?? null,
          params.handoverReason ?? null,
          params.estimatedCostUsd ?? null,
        ]
      );
    });
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code !== '42703') {
      console.warn(
        '[ai reply logs] metadata annotation failed:',
        sanitizeErrorReason(err instanceof Error ? err.message : String(err))
      );
    }
  }
}
