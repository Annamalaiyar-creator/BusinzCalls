import { query } from '@/lib/db/pool';
import { loadAiConfig } from './config';
import { buildConversationContext } from './context';
import { retrieveKnowledge } from './knowledge';
import { generateReply } from './generate';
import { generateReplyWithAuthorizedTools } from './tool-runner';
import { loadConversationSalesContext } from './sales-context';
import { processLeadAutomationForConversation } from '@/lib/leads/automation-service';
import { buildSystemPrompt } from './defaults';
import { buildHandoffSummary } from './handoff';
import {
  applyAiAutoAssignment,
  buildAutoAssignSystemAddon,
  listAssignableSalespeople,
  parseAssignDirective,
} from './auto-assign';
import { logAiUsage } from './usage';
import type { AiUsage } from './types';
import { latestUserMessage } from './query';
import {
  DEFAULT_APPROVED_TEST_NUMBERS,
  isApprovedTestNumber,
} from './reply-eligibility';
import {
  annotateAiReplyLogMetadata,
  claimIncomingAiReplyLog,
  finalizeAiReplyLog,
  recordAiReplyLog,
} from './reply-logs';
import {
  agentToRuntimeAiConfig,
  detectHandoverTrigger,
  getDecryptedAiAgent,
  isWithinWorkingHours,
  resolveAiAgentForInbound,
  type DecryptedAiAgent,
  type RoutingReason,
} from './agents';
import { evaluateAndApplyAutoResume } from './takeover';
import {
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send';
import { sendTypingIndicator } from '@/lib/whatsapp/meta-api';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { evaluateCompanyAccess, type EnabledFeatures } from '@/lib/entitlements/service';
import {
  reconcileMeteredUsage,
  reserveMeteredUsage,
} from '@/lib/entitlements/quotas';

interface DispatchArgs {
  accountId: string;
  conversationId: string;
  contactId: string;
  configOwnerUserId: string;
  inboundMessageId?: string;
  contentType?: string;
  whatsappConfigId?: string;
}

const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function dispatchInboundToAiReply(
  args: DispatchArgs
): Promise<void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
    contentType = 'text',
    whatsappConfigId,
  } = args;

  const startedAt = Date.now();
  let logProvider: string | null = null;
  let logModel: string | null = null;
  let claimId: string | null = null;
  let metaSendAttempted = false;
  let effectiveWhatsappConfigId: string | null = whatsappConfigId ?? null;
  let resolvedAgent: DecryptedAiAgent | null = null;
  let routingReason: RoutingReason | null = null;

  try {
    // Peek the latest inbound message text so Multi-Mind routing can pick the best specialist agent
    let peekInboundText: string | null = null;
    if (inboundMessageId) {
      const msgRes = await query<{ content_text: string | null }>(
        `SELECT content_text FROM public.messages WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [inboundMessageId, accountId]
      ).catch(() => null);
      peekInboundText = msgRes?.rows[0]?.content_text ?? null;
    }

    // Load conversation first only if multi-agent routing might apply;
    // gracefully fall back to loadAiConfig when 0012 is not present or no agent exists.
    const multiAgent = await resolveAiAgentForInbound({
      accountId,
      conversationId,
      whatsappConfigId: effectiveWhatsappConfigId,
      inboundText: peekInboundText,
    }).catch(() => null);

    if (multiAgent) {
      resolvedAgent = multiAgent.agent;
      routingReason = multiAgent.routingReason;
    }

    const config = resolvedAgent
      ? agentToRuntimeAiConfig(resolvedAgent)
      : await loadAiConfig(accountId, {
          whatsappConfigId: effectiveWhatsappConfigId ?? undefined,
        });
    if (!config) {
      await recordAiReplyLog({
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        replyStatus: 'skipped',
        skippedReason: 'ai_not_configured',
      });
      return;
    }

    logProvider = config.provider;
    logModel = config.model;

    if (config.isActive === false) {
      await recordAiReplyLog({
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        replyStatus: 'skipped',
        skippedReason: 'assistant_disabled',
      });
      return;
    }

    const effectiveMode =
      config.replyMode ?? (config.autoReplyEnabled ? 'live' : 'disabled');
    if (effectiveMode === 'disabled' || !config.autoReplyEnabled) {
      await recordAiReplyLog({
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        replyStatus: 'skipped',
        skippedReason: 'mode_disabled',
      });
      return;
    }

    if (contentType !== 'text') {
      await recordAiReplyLog({
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        replyStatus: 'skipped',
        skippedReason: 'unsupported_message_type',
      });
      return;
    }

    let contactPhone: string | null = null;
    if (effectiveMode === 'test') {
      const { rows: contactRows } = await query<{ phone: string | null }>(
        `SELECT phone FROM public.contacts WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [contactId, accountId]
      );
      contactPhone = contactRows[0]?.phone ?? null;
      const approved =
        config.approvedTestNumbers ?? [...DEFAULT_APPROVED_TEST_NUMBERS];
      if (!isApprovedTestNumber(contactPhone, approved)) {
        await recordAiReplyLog({
          accountId,
          whatsappConfigId: effectiveWhatsappConfigId,
          conversationId,
          contactId,
          incomingMessageId: inboundMessageId,
          provider: logProvider,
          model: logModel,
          replyStatus: 'skipped',
          skippedReason: 'not_in_test_numbers',
        });
        return;
      }
    }

    const { rows: autoResponders } = await query<{ id: string }>(
      `SELECT id FROM public.automations
       WHERE account_id = $1
         AND is_active = true
         AND trigger_type = ANY($2::text[])
       LIMIT 1`,
      [accountId, ['new_message_received', 'keyword_match']]
    );
    if (autoResponders.length > 0) {
      await recordAiReplyLog({
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        replyStatus: 'skipped',
        skippedReason: 'automation_handled',
      });
      return;
    }

    await evaluateAndApplyAutoResume({ accountId, conversationId }).catch(() => null);

    let convRows: Array<{
      assigned_agent_id: string | null;
      ai_autoreply_disabled: boolean;
      human_takeover_active?: boolean;
      manual_pause?: boolean;
      escalation_locked?: boolean;
      ai_control_mode?: string | null;
      takeover_fence_version?: number;
      ai_reply_count: number;
      status?: string;
      account_status?: string | null;
      access_type?: string | null;
      trial_days?: number | null;
      trial_starts_at?: string | null;
      trial_ends_at?: string | null;
      trial_start_policy?: string | null;
      trial_grace_days?: number | null;
      trial_grace_ends_at?: string | null;
      expiry_behavior?: string | null;
      subscription_ends_at?: string | null;
      enabled_features?: Partial<EnabledFeatures> | null;
      timezone?: string | null;
      last_inbound_at?: string | null;
      whatsapp_config_id?: string | null;
    }>;
    try {
      const res = await query<{
        assigned_agent_id: string | null;
        ai_autoreply_disabled: boolean;
        human_takeover_active?: boolean;
        manual_pause?: boolean;
        escalation_locked?: boolean;
        ai_control_mode?: string | null;
        takeover_fence_version?: number;
        ai_reply_count: number;
        status?: string;
        account_status?: string | null;
        access_type?: string | null;
        trial_days?: number | null;
        trial_starts_at?: string | null;
        trial_ends_at?: string | null;
        trial_start_policy?: string | null;
        trial_grace_days?: number | null;
        trial_grace_ends_at?: string | null;
        expiry_behavior?: string | null;
        subscription_ends_at?: string | null;
        enabled_features?: Partial<EnabledFeatures> | null;
        timezone?: string | null;
        last_inbound_at?: string | null;
        whatsapp_config_id?: string | null;
      }>(
        `SELECT assigned_agent_id, ai_autoreply_disabled, ai_reply_count, c.status, c.last_inbound_at, c.whatsapp_config_id,
                COALESCE(c.human_takeover_active, false) AS human_takeover_active,
                COALESCE(c.manual_pause, false) AS manual_pause,
                COALESCE(c.escalation_locked, false) AS escalation_locked,
                COALESCE(c.takeover_fence_version, 0) AS takeover_fence_version,
                c.ai_control_mode,
                a.status AS account_status,
                a.access_type,
                a.trial_days,
                a.trial_starts_at::text,
                a.trial_ends_at::text,
                a.trial_start_policy,
                a.trial_grace_days,
                a.trial_grace_ends_at::text,
                a.expiry_behavior,
                a.subscription_ends_at::text,
                a.enabled_features,
                a.timezone
         FROM public.conversations c
         LEFT JOIN public.accounts a ON a.id = c.account_id
         WHERE c.id = $1 AND c.account_id = $2
         LIMIT 1`,
        [conversationId, accountId]
      );
      convRows = res.rows;
    } catch (err) {
      if ((err as { code?: string })?.code !== '42703') throw err;
      const res = await query<{
        assigned_agent_id: string | null;
        ai_autoreply_disabled: boolean;
        ai_reply_count: number;
        status?: string;
        last_inbound_at?: string | null;
        whatsapp_config_id?: string | null;
      }>(
        `SELECT assigned_agent_id, ai_autoreply_disabled, ai_reply_count, status, last_inbound_at, whatsapp_config_id
         FROM public.conversations
         WHERE id = $1 AND account_id = $2
         LIMIT 1`,
        [conversationId, accountId]
      );
      convRows = res.rows;
    }
    const conv = convRows[0];
    if (!conv) return;
    const initialFenceVersion = conv.takeover_fence_version ?? 0;
    if (!effectiveWhatsappConfigId && conv.whatsapp_config_id) {
      effectiveWhatsappConfigId = conv.whatsapp_config_id;
    }

    const humanTakeover = Boolean(
      conv.assigned_agent_id ||
        conv.ai_autoreply_disabled ||
        conv.human_takeover_active ||
        conv.manual_pause ||
        conv.escalation_locked
    );
    if (humanTakeover) {
      await recordAiReplyLog({
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        replyStatus: 'skipped',
        skippedReason: 'human_takeover',
        humanTakeover: true,
      });
      return;
    }

    if (conv.ai_control_mode === 'draft_only' || conv.ai_control_mode === 'ai_disabled') {
      await recordAiReplyLog({
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        replyStatus: 'skipped',
        skippedReason: conv.ai_control_mode === 'draft_only' ? 'draft_only_mode' : 'ai_disabled',
      });
      return;
    }

    if (conv.status === 'closed') {
      await recordAiReplyLog({
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        replyStatus: 'skipped',
        skippedReason: 'conversation_closed',
      });
      return;
    }

    if (conv.account_status) {
      const ent = evaluateCompanyAccess({
        id: accountId,
        name: '',
        timezone: conv.timezone ?? 'Asia/Kolkata',
        status: conv.account_status,
        access_type: conv.access_type ?? 'unconfigured',
        trial_days: conv.trial_days ?? null,
        trial_starts_at: conv.trial_starts_at ?? null,
        trial_ends_at: conv.trial_ends_at ?? null,
        trial_start_policy: conv.trial_start_policy ?? 'on_owner_accept',
        trial_grace_days: conv.trial_grace_days ?? 0,
        trial_grace_ends_at: conv.trial_grace_ends_at ?? null,
        expiry_behavior: conv.expiry_behavior ?? 'read_only',
        subscription_ends_at: conv.subscription_ends_at ?? null,
        configured_limits: null,
        enabled_features: conv.enabled_features ?? null,
        owner_user_id: null,
        lifecycle_version: 1,
      });
      if (!ent.canExecuteOutbound || !ent.enabledFeatures.ai_automation) {
        await recordAiReplyLog({
          accountId,
          whatsappConfigId: effectiveWhatsappConfigId,
          conversationId,
          contactId,
          incomingMessageId: inboundMessageId,
          provider: logProvider,
          model: logModel,
          replyStatus: 'skipped',
          skippedReason: ent.isSuspended
            ? 'company_suspended'
            : ent.isExpired
              ? 'trial_expired'
              : 'ai_automation_disabled',
        });
        return;
      }
    }

    if (conv.last_inbound_at) {
      const inboundAgeMs = Date.now() - new Date(conv.last_inbound_at).getTime();
      if (Number.isFinite(inboundAgeMs) && inboundAgeMs > REPLY_WINDOW_MS) {
        await recordAiReplyLog({
          accountId,
          whatsappConfigId: effectiveWhatsappConfigId,
          conversationId,
          contactId,
          incomingMessageId: inboundMessageId,
          provider: logProvider,
          model: logModel,
          replyStatus: 'skipped',
          skippedReason: 'window_expired',
        });
        return;
      }
    }

    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) {
      await recordAiReplyLog({
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        replyStatus: 'skipped',
        skippedReason: 'max_replies_reached',
      });
      return;
    }

    const messages = await buildConversationContext(conversationId);
    if (messages.length === 0) {
      await recordAiReplyLog({
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        replyStatus: 'skipped',
        skippedReason: 'empty_context',
      });
      return;
    }

    // Prevent AI-to-AI loops: the latest context turn must be from the customer ('user').
    if (messages[messages.length - 1]?.role !== 'user') {
      await recordAiReplyLog({
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        replyStatus: 'skipped',
        skippedReason: 'ai_loop_prevented',
      });
      return;
    }

    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount
    );
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`
      );
      await recordAiReplyLog({
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        replyStatus: 'skipped',
        skippedReason: 'rate_limited',
      });
      return;
    }

    // Atomic incoming-message claim BEFORE invoking AI or Meta typing indicator.
    const claim = await claimIncomingAiReplyLog({
      accountId,
      userId: configOwnerUserId,
      whatsappConfigId: effectiveWhatsappConfigId,
      conversationId,
      contactId,
      incomingMessageId: inboundMessageId,
      provider: logProvider,
      model: logModel,
    });
    if (!claim.claimed) {
      if (claim.reason === 'claim_error') {
        console.error(
          '[ai auto-reply] aborting reply because atomic claim failed (fail-closed).'
        );
        return;
      }
      await recordAiReplyLog({
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        replyStatus: 'skipped',
        skippedReason: 'duplicate_inbound',
      });
      return;
    }
    claimId = claim.claimId;

    if (resolvedAgent) {
      void annotateAiReplyLogMetadata({
        accountId,
        claimId,
        agentId: resolvedAgent.id,
        assignedEmployeeId: conv.assigned_agent_id,
        routingReason,
        replyMode: resolvedAgent.reply_mode,
      });

      if (!isWithinWorkingHours(resolvedAgent.working_hours)) {
        await finalizeAiReplyLog(claimId, {
          accountId,
          whatsappConfigId: effectiveWhatsappConfigId,
          conversationId,
          contactId,
          incomingMessageId: inboundMessageId,
          provider: logProvider,
          model: logModel,
          replyStatus: 'skipped',
          skippedReason: 'outside_working_hours',
        });
        return;
      }

      const latestInbound = latestUserMessage(messages);
      const handoverCheck = detectHandoverTrigger(
        latestInbound,
        resolvedAgent.handover_rules
      );
      if (handoverCheck.triggered) {
        const summary = buildHandoffSummary({
          messages,
          replyCount: conv.ai_reply_count ?? 0,
        });
        await query(
          `UPDATE public.conversations
           SET ai_autoreply_disabled = true,
               human_takeover_active = true,
               escalation_locked = true,
               ai_control_mode = 'human_active',
               takeover_fence_version = COALESCE(takeover_fence_version, 0) + 1,
               ai_handoff_summary = $2,
               ai_handover_reason = $4
           WHERE id = $1 AND account_id = $3`,
          [conversationId, summary, accountId, handoverCheck.reason]
        ).catch(() => {});
        await finalizeAiReplyLog(claimId, {
          accountId,
          whatsappConfigId: effectiveWhatsappConfigId,
          conversationId,
          contactId,
          incomingMessageId: inboundMessageId,
          provider: logProvider,
          model: logModel,
          replyStatus: 'handoff',
          skippedReason: handoverCheck.reason,
          humanTakeover: true,
        });
        void annotateAiReplyLogMetadata({
          accountId,
          claimId,
          handoverReason: handoverCheck.reason,
        });
        return;
      }
    }

    if (inboundMessageId) {
      await showTypingIndicator(
        accountId,
        inboundMessageId,
        effectiveWhatsappConfigId ?? undefined
      );
    }

    const knowledge = await retrieveKnowledge(
      accountId,
      config,
      latestUserMessage(messages),
      5,
      resolvedAgent ? { agentId: resolvedAgent.id } : undefined
    );

    const assignableTeam = conv.assigned_agent_id
      ? []
      : await listAssignableSalespeople(accountId);
    const assignAddon = buildAutoAssignSystemAddon(assignableTeam);

    const baseSystemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
      language: resolvedAgent?.language ?? null,
    });
    const systemPrompt = assignAddon
      ? `${baseSystemPrompt}\n\n${assignAddon}`
      : baseSystemPrompt;

    const usageIdemKey = inboundMessageId
      ? `ai_req:${inboundMessageId}`
      : `ai_req:${conversationId}:${Date.now()}`;
    const tokenIdemKey = `${usageIdemKey}:tokens`;
    const boundedTokens = 500;
    await reserveMeteredUsage({
      accountId,
      metricKey: 'ai_requests',
      amount: 1,
      idempotencyKey: usageIdemKey,
    });
    try {
      await reserveMeteredUsage({
        accountId,
        metricKey: 'ai_tokens',
        amount: boundedTokens,
        idempotencyKey: tokenIdemKey,
      });
    } catch (tokErr) {
      await reconcileMeteredUsage({
        accountId,
        idempotencyKey: usageIdemKey,
        status: 'released',
      }).catch(() => {});
      throw tokErr;
    }

    let text: string | null = null;
    let handoff = false;
    let usage: AiUsage | null = null;
    try {
      const generated = resolvedAgent
        ? await generateReplyWithAuthorizedTools({
            accountId,
            agentId: resolvedAgent.id,
            conversationId,
            inboundMessageId: inboundMessageId ?? null,
            config,
            systemPrompt,
            messages,
          })
        : await generateReply({
            config,
            accountId,
            task: 'replies',
            systemPrompt,
            messages,
          });
      const parsedAssign = parseAssignDirective(generated.text);
      text = parsedAssign.cleanText;
      handoff = generated.handoff;
      usage = generated.usage;
      if (parsedAssign.assignTarget && assignableTeam.length > 0 && !conv.assigned_agent_id) {
        void applyAiAutoAssignment({
          accountId,
          conversationId,
          target: parsedAssign.assignTarget,
          team: assignableTeam,
        }).catch(() => {});
      }
      await reconcileMeteredUsage({
        accountId,
        idempotencyKey: usageIdemKey,
        status: 'committed',
        actualAmount: 1,
        inputTokens: usage?.promptTokens ?? 0,
        outputTokens: usage?.completionTokens ?? 0,
      }).catch(() => {});
      await reconcileMeteredUsage({
        accountId,
        idempotencyKey: tokenIdemKey,
        status: 'committed',
        actualAmount: (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0),
        inputTokens: usage?.promptTokens ?? 0,
        outputTokens: usage?.completionTokens ?? 0,
      }).catch(() => {});
    } catch (genErr) {
      await reconcileMeteredUsage({
        accountId,
        idempotencyKey: usageIdemKey,
        status: 'released',
      }).catch(() => {});
      await reconcileMeteredUsage({
        accountId,
        idempotencyKey: tokenIdemKey,
        status: 'released',
      }).catch(() => {});
      throw genErr;
    }

    void logAiUsage({
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage: usage ?? null,
    });

    void (async () => {
      try {
        if (process.env.VITEST) return;
        const [salesContext, contactRes] = await Promise.all([
          loadConversationSalesContext(accountId, conversationId),
          query<{ name: string | null; phone: string | null; email: string | null }>(
            `SELECT name, phone, email FROM public.contacts WHERE id = $1 AND account_id = $2 LIMIT 1`,
            [contactId, accountId]
          ),
        ]);
        const contactRow = contactRes.rows[0] ?? null;
        await processLeadAutomationForConversation({
          accountId,
          conversationId,
          agentId: resolvedAgent?.id ?? null,
          contactName: contactRow?.name ?? null,
          contactPhone: contactRow?.phone ?? null,
          contactEmail: contactRow?.email ?? null,
          messages,
          salesContext,
        });
      } catch (leadErr) {
        console.error('[auto-reply] Lead automation error (non-blocking):', leadErr);
      }
    })();

    const responseTimeMs = Date.now() - startedAt;

    if (handoff || !text || !text.trim()) {
      const summary = buildHandoffSummary({
        messages,
        replyCount: conv.ai_reply_count ?? 0,
      });
      await query(
        `UPDATE public.conversations
         SET ai_autoreply_disabled = true,
             human_takeover_active = true,
             escalation_locked = true,
             ai_control_mode = 'human_active',
             takeover_fence_version = COALESCE(takeover_fence_version, 0) + 1,
             ai_handoff_summary = $2
         WHERE id = $1 AND account_id = $3`,
        [conversationId, summary, accountId]
      );
      if (config.handoffAgentId) {
        await query(
          `UPDATE public.conversations c
           SET assigned_agent_id = $2
           WHERE c.id = $1 AND c.account_id = $3 AND c.assigned_agent_id IS NULL
             AND EXISTS (
               SELECT 1 FROM public.workspace_employees we
               WHERE we.account_id = $3 AND we.user_id = $2 AND we.is_active = true
             )`,
          [conversationId, config.handoffAgentId, accountId]
        );
      }
      await finalizeAiReplyLog(claimId, {
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        responseTimeMs,
        promptTokens: usage?.promptTokens,
        completionTokens: usage?.completionTokens,
        totalTokens: usage?.totalTokens,
        replyStatus: 'handoff',
        skippedReason: handoff ? 'model_handoff' : 'empty_ai_response',
        humanTakeover: true,
      });
      return;
    }

    if (
      inboundMessageId &&
      (await hasNewerInbound(conversationId, inboundMessageId))
    ) {
      await finalizeAiReplyLog(claimId, {
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        responseTimeMs,
        promptTokens: usage?.promptTokens,
        completionTokens: usage?.completionTokens,
        totalTokens: usage?.totalTokens,
        replyStatus: 'skipped',
        skippedReason: 'superseded_by_newer_inbound',
      });
      return;
    }

    // Pre-send recheck: re-verify replyMode, test-number eligibility, human takeover,
    // and reply limits immediately before sending.
    const latestConfig = resolvedAgent
      ? await getDecryptedAiAgent(accountId, resolvedAgent.id, configOwnerUserId).then(
          (agent) =>
            agent && !agent.archived_at && agent.is_active
              ? agentToRuntimeAiConfig(agent)
              : null
        )
      : await loadAiConfig(accountId, {
          whatsappConfigId: effectiveWhatsappConfigId ?? undefined,
        });
    const latestMode = latestConfig
      ? (latestConfig.replyMode ?? (latestConfig.autoReplyEnabled ? 'live' : 'disabled'))
      : 'disabled';
    if (!latestConfig || latestMode === 'disabled' || !latestConfig.autoReplyEnabled) {
      await finalizeAiReplyLog(claimId, {
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        responseTimeMs,
        replyStatus: 'skipped',
        skippedReason: 'pre_send_mode_disabled',
      });
      return;
    }
    if (latestMode === 'test') {
      const latestApproved =
        latestConfig.approvedTestNumbers ?? [...DEFAULT_APPROVED_TEST_NUMBERS];
      if (!isApprovedTestNumber(contactPhone, latestApproved)) {
        await finalizeAiReplyLog(claimId, {
          accountId,
          whatsappConfigId: effectiveWhatsappConfigId,
          conversationId,
          contactId,
          incomingMessageId: inboundMessageId,
          provider: logProvider,
          model: logModel,
          responseTimeMs,
          replyStatus: 'skipped',
          skippedReason: 'pre_send_not_in_test_numbers',
        });
        return;
      }
    }

    let claimedRows: Array<{ id: string }>;
    try {
      const claimRes = await query<{ id: string }>(
        `UPDATE public.conversations
         SET ai_reply_count = ai_reply_count + 1
         WHERE id = $1
           AND account_id = $2
           AND ai_reply_count < $3
           AND ai_autoreply_disabled = false
           AND assigned_agent_id IS NULL
           AND COALESCE(human_takeover_active, false) = false
           AND COALESCE(manual_pause, false) = false
           AND COALESCE(escalation_locked, false) = false
           AND COALESCE(ai_control_mode, 'ai_active') = 'ai_active'
           AND COALESCE(takeover_fence_version, 0) = $4
           AND COALESCE(status, 'open') <> 'closed'
         RETURNING id`,
        [conversationId, accountId, latestConfig.autoReplyMaxPerConversation, initialFenceVersion]
      );
      claimedRows = claimRes.rows;
    } catch (err) {
      if ((err as { code?: string })?.code !== '42703') throw err;
      const claimRes = await query<{ id: string }>(
        `UPDATE public.conversations
         SET ai_reply_count = ai_reply_count + 1
         WHERE id = $1
           AND account_id = $2
           AND ai_reply_count < $3
           AND ai_autoreply_disabled = false
           AND assigned_agent_id IS NULL
           AND COALESCE(status, 'open') <> 'closed'
         RETURNING id`,
        [conversationId, accountId, latestConfig.autoReplyMaxPerConversation]
      );
      claimedRows = claimRes.rows;
    }
    if (claimedRows.length === 0) {
      await finalizeAiReplyLog(claimId, {
        accountId,
        whatsappConfigId: effectiveWhatsappConfigId,
        conversationId,
        contactId,
        incomingMessageId: inboundMessageId,
        provider: logProvider,
        model: logModel,
        responseTimeMs,
        replyStatus: 'skipped',
        skippedReason: 'pre_send_takeover_or_limit',
        humanTakeover: true,
      });
      return;
    }

    metaSendAttempted = true;
    let sendResult: { whatsapp_message_id: string };
    try {
      sendResult = await engineSendText({
        accountId,
        userId: configOwnerUserId,
        conversationId,
        contactId,
        text: text.trim(),
        aiGenerated: true,
      });
    } catch (sendErr) {
      await query(
        `UPDATE public.conversations
         SET ai_reply_count = GREATEST(0, ai_reply_count - 1)
         WHERE id = $1 AND account_id = $2`,
        [conversationId, accountId]
      ).catch(() => {});
      throw sendErr;
    }

    await finalizeAiReplyLog(claimId, {
      accountId,
      whatsappConfigId: effectiveWhatsappConfigId,
      conversationId,
      contactId,
      incomingMessageId: inboundMessageId,
      outgoingMessageId: sendResult?.whatsapp_message_id ?? null,
      provider: logProvider,
      model: logModel,
      responseTimeMs,
      promptTokens: usage?.promptTokens,
      completionTokens: usage?.completionTokens,
      totalTokens: usage?.totalTokens,
      replyStatus: 'sent',
    });
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err);
    const rawMsg = err instanceof Error ? err.message : String(err);
    await finalizeAiReplyLog(claimId, {
      accountId,
      whatsappConfigId: effectiveWhatsappConfigId,
      conversationId,
      contactId,
      incomingMessageId: inboundMessageId,
      provider: logProvider,
      model: logModel,
      responseTimeMs: Date.now() - startedAt,
      // If Meta send was already attempted, keep 'processing' so the partial
      // unique index permanently blocks duplicate automatic retries.
      replyStatus: metaSendAttempted ? 'processing' : 'failed',
      failureReason: metaSendAttempted
        ? `uncertain_meta_delivery: ${rawMsg}`
        : rawMsg,
    });
  }
}

async function hasNewerInbound(
  conversationId: string,
  inboundMessageId: string
): Promise<boolean> {
  try {
    const { rows } = await query<{ message_id: string | null }>(
      `SELECT message_id
       FROM public.messages
       WHERE conversation_id = $1 AND sender_type = 'customer'
       ORDER BY created_at DESC
       LIMIT 1`,
      [conversationId]
    );
    if (rows.length === 0) return false;
    return rows[0].message_id !== inboundMessageId;
  } catch {
    return false;
  }
}

async function showTypingIndicator(
  accountId: string,
  inboundMessageId: string,
  whatsappConfigId?: string
): Promise<void> {
  try {
    const creds = whatsappConfigId
      ? await loadAccountMetaCredentials(accountId, whatsappConfigId)
      : await loadAccountMetaCredentials(accountId);
    if (!creds || (creds.providerKey && creds.providerKey !== 'meta_cloud')) return;
    await sendTypingIndicator({
      phoneNumberId: creds.phoneNumberId,
      accessToken: creds.accessToken,
      messageId: inboundMessageId,
    });
  } catch (err) {
    console.warn(
      '[ai auto-reply] typing indicator failed (non-fatal):',
      err
    );
  }
}
