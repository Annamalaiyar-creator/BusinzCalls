import type { PoolClient } from 'pg';
import { query, withTenantTransaction } from '@/lib/db/pool';

export type TakeoverSource =
  | 'manual_dashboard'
  | 'whatsapp_business_app'
  | 'whatsapp_web'
  | 'linked_device'
  | 'escalation'
  | 'api';

export type ConversationAiState =
  | 'ai_active'
  | 'human_active'
  | 'draft_only'
  | 'ai_disabled';

export const AUTO_RESUME_PRESETS = [
  { label: '15 minutes', minutes: 15 },
  { label: '30 minutes', minutes: 30 },
  { label: '1 hour', minutes: 60 },
  { label: '4 hours', minutes: 240 },
  { label: '24 hours', minutes: 1440 },
  { label: 'Manual resume only', minutes: null },
] as const;

export const MAX_ECHO_AGE_MS = 5 * 60 * 1000;

export function computeAiResumeAt(
  autoResumeMinutes: number | null | undefined,
  fromDate: Date = new Date()
): string | null {
  if (
    typeof autoResumeMinutes !== 'number' ||
    !Number.isFinite(autoResumeMinutes) ||
    autoResumeMinutes <= 0
  ) {
    return null;
  }
  return new Date(fromDate.getTime() + autoResumeMinutes * 60 * 1000).toISOString();
}

export function deriveConversationAiState(params: {
  globalReplyMode?: string | null;
  globalControlMode?: string | null;
  numberControlMode?: string | null;
  conversationControlMode?: string | null;
  humanTakeoverActive?: boolean | null;
  aiAutoreplyDisabled?: boolean | null;
  manualPause?: boolean | null;
  escalationLocked?: boolean | null;
}): ConversationAiState {
  if (
    params.globalReplyMode === 'disabled' ||
    params.globalControlMode === 'ai_disabled' ||
    params.numberControlMode === 'ai_disabled' ||
    params.conversationControlMode === 'ai_disabled'
  ) {
    return 'ai_disabled';
  }
  if (
    params.humanTakeoverActive ||
    params.aiAutoreplyDisabled ||
    params.manualPause ||
    params.escalationLocked ||
    params.conversationControlMode === 'human_active'
  ) {
    return 'human_active';
  }
  if (
    params.conversationControlMode === 'draft_only' ||
    params.numberControlMode === 'draft_only' ||
    params.globalControlMode === 'draft_only'
  ) {
    return 'draft_only';
  }
  return 'ai_active';
}

export function isHistoricalOrStaleEcho(params: {
  sentAtIso: string;
  connectedAtIso?: string | null;
  lastAiResumedAtIso?: string | null;
  lastHumanReplyAt?: string | null;
  /** @deprecated Kept optional for backwards compatibility; no longer rejects delayed live echoes by age alone. */
  now?: Date;
  maxEchoAgeMs?: number;
}): boolean {
  const sentMs = new Date(params.sentAtIso).getTime();
  if (!Number.isFinite(sentMs)) return true;

  // 1. Historical sync: message predates the WhatsApp connection's connected_at timestamp
  if (params.connectedAtIso) {
    const connectedMs = new Date(params.connectedAtIso).getTime();
    if (Number.isFinite(connectedMs) && sentMs < connectedMs - 60_000) {
      return true;
    }
  }

  // 2. Out-of-order echo from before a manual/auto AI resume: never re-pause newer AI state
  if (params.lastAiResumedAtIso) {
    const resumedMs = new Date(params.lastAiResumedAtIso).getTime();
    if (Number.isFinite(resumedMs) && sentMs < resumedMs) {
      return true;
    }
  }

  // 3. Out-of-order older human reply: never overwrite a newer human reply timestamp
  if (params.lastHumanReplyAt) {
    const lastMs = new Date(params.lastHumanReplyAt).getTime();
    if (Number.isFinite(lastMs) && sentMs < lastMs) {
      return true;
    }
  }

  // Only enforce maxEchoAgeMs if explicitly passed by a caller
  if (typeof params.maxEchoAgeMs === 'number' && params.now) {
    if (params.now.getTime() - sentMs > params.maxEchoAgeMs) {
      return true;
    }
  }

  return false;
}

export async function cancelQueuedAiReplies(params: {
  accountId: string;
  conversationId: string;
  reason?: string;
  client?: PoolClient;
}): Promise<number> {
  const exec = params.client
    ? (sql: string, values: unknown[]) => params.client!.query(sql, values)
    : (sql: string, values: unknown[]) => query(sql, values);

  const res = await exec(
    `UPDATE public.ai_request_queue
     SET status = 'cancelled',
         error_code = $3,
         updated_at = now()
     WHERE account_id = $1
       AND conversation_id = $2
       AND status IN ('queued', 'claimed')`,
    [params.accountId, params.conversationId, params.reason ?? 'human_takeover']
  ).catch(() => ({ rowCount: 0 }));

  return res.rowCount ?? 0;
}

export async function activateHumanTakeover(params: {
  accountId: string;
  conversationId: string;
  whatsappConfigId?: string | null;
  source: TakeoverSource;
  actorUserId?: string | null;
  sentAtIso?: string;
  isManualPause?: boolean;
  escalationLocked?: boolean;
  assignToActor?: boolean;
  details?: Record<string, unknown>;
  client?: PoolClient;
}): Promise<{
  activated: boolean;
  extended: boolean;
  aiResumeAt: string | null;
  cancelledQueued: number;
}> {
  const run = async (client: PoolClient) => {
    const sentAtIso = params.sentAtIso ?? new Date().toISOString();
    const sentDate = new Date(sentAtIso);

    const convRes = await client.query<{
      id: string;
      whatsapp_config_id: string | null;
      human_takeover_active: boolean;
      ai_autoreply_disabled: boolean;
      manual_pause: boolean;
      escalation_locked: boolean;
    }>(
      `SELECT id, whatsapp_config_id,
              COALESCE(human_takeover_active, false) AS human_takeover_active,
              COALESCE(ai_autoreply_disabled, false) AS ai_autoreply_disabled,
              COALESCE(manual_pause, false) AS manual_pause,
              COALESCE(escalation_locked, false) AS escalation_locked
       FROM public.conversations
       WHERE id = $1 AND account_id = $2
       FOR UPDATE`,
      [params.conversationId, params.accountId]
    );

    if (convRes.rows.length === 0) {
      return { activated: false, extended: false, aiResumeAt: null, cancelledQueued: 0 };
    }

    const conv = convRes.rows[0];
    const effectiveConfigId = params.whatsappConfigId ?? conv.whatsapp_config_id ?? null;

    // Look up auto_resume_minutes for this connection or workspace default
    const cfgRes = await client.query<{ auto_resume_minutes: number | null }>(
      `SELECT auto_resume_minutes
       FROM public.ai_configs
       WHERE account_id = $1
         AND ($2::uuid IS NULL OR whatsapp_config_id = $2 OR whatsapp_config_id IS NULL)
       ORDER BY (whatsapp_config_id = $2) DESC NULLS LAST, updated_at DESC
       LIMIT 1`,
      [params.accountId, effectiveConfigId]
    );
    const autoResumeMinutes = cfgRes.rows[0]?.auto_resume_minutes ?? null;

    const staysManual =
      Boolean(params.isManualPause) ||
      Boolean(params.escalationLocked) ||
      conv.manual_pause ||
      conv.escalation_locked;

    const aiResumeAt = staysManual ? null : computeAiResumeAt(autoResumeMinutes, sentDate);
    const wasAlreadyTakenOver = conv.human_takeover_active || conv.ai_autoreply_disabled;

    await client.query(
      `UPDATE public.conversations
       SET human_takeover_active = true,
           ai_autoreply_disabled = true,
           human_takeover_at = COALESCE(human_takeover_at, now()),
           takeover_source = $3,
           takeover_by_user_id = COALESCE($4, takeover_by_user_id),
           assigned_agent_id = CASE WHEN $5::boolean AND $4::uuid IS NOT NULL THEN $4 ELSE assigned_agent_id END,
           last_human_reply_at = $6::timestamptz,
           ai_resume_at = $7::timestamptz,
           manual_pause = CASE WHEN $8::boolean THEN true ELSE manual_pause END,
           escalation_locked = CASE WHEN $9::boolean THEN true ELSE escalation_locked END,
           ai_control_mode = 'human_active',
           takeover_fence_version = COALESCE(takeover_fence_version, 0) + 1,
           updated_at = now()
       WHERE id = $1 AND account_id = $2`,
      [
        params.conversationId,
        params.accountId,
        params.source,
        params.actorUserId ?? null,
        Boolean(params.assignToActor),
        sentAtIso,
        aiResumeAt,
        Boolean(params.isManualPause),
        Boolean(params.escalationLocked),
      ]
    );

    const cancelledQueued = await cancelQueuedAiReplies({
      accountId: params.accountId,
      conversationId: params.conversationId,
      reason: params.source,
      client,
    });

    const eventType = params.isManualPause
      ? 'manual_pause'
      : params.escalationLocked
        ? 'escalation_lock'
        : wasAlreadyTakenOver
          ? 'human_reply_extended'
          : 'human_takeover';

    await client.query(
      `INSERT INTO public.conversation_takeover_events (
         account_id, conversation_id, whatsapp_config_id, actor_user_id,
         event_type, source, resume_at, details
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::jsonb)`,
      [
        params.accountId,
        params.conversationId,
        effectiveConfigId,
        params.actorUserId ?? null,
        eventType,
        params.source,
        aiResumeAt,
        JSON.stringify(params.details ?? {}),
      ]
    );

    return {
      activated: !wasAlreadyTakenOver,
      extended: wasAlreadyTakenOver,
      aiResumeAt,
      cancelledQueued,
    };
  };

  if (params.client) {
    return run(params.client);
  }
  return withTenantTransaction(
    { accountId: params.accountId, userId: params.actorUserId ?? null },
    run
  );
}

export async function resumeAiForConversation(params: {
  accountId: string;
  conversationId: string;
  actorUserId?: string | null;
  source?: TakeoverSource | 'auto_resume';
  isAutoResume?: boolean;
  client?: PoolClient;
}): Promise<boolean> {
  const run = async (client: PoolClient) => {
    const res = await client.query<{ whatsapp_config_id: string | null }>(
      `UPDATE public.conversations
       SET human_takeover_active = false,
           ai_autoreply_disabled = false,
           manual_pause = false,
           escalation_locked = false,
           ai_resume_at = NULL,
           assigned_agent_id = NULL,
           ai_handoff_summary = NULL,
           ai_handover_reason = NULL,
           ai_reply_count = 0,
           ai_control_mode = 'ai_active',
           last_ai_resumed_at = now(),
           takeover_fence_version = COALESCE(takeover_fence_version, 0) + 1,
           updated_at = now()
       WHERE id = $1 AND account_id = $2
       RETURNING whatsapp_config_id`,
      [params.conversationId, params.accountId]
    );
    if (res.rows.length === 0) return false;

    await client.query(
      `INSERT INTO public.conversation_takeover_events (
         account_id, conversation_id, whatsapp_config_id, actor_user_id,
         event_type, source, details
       ) VALUES ($1, $2, $3, $4, $5, $6, '{}'::jsonb)`,
      [
        params.accountId,
        params.conversationId,
        res.rows[0].whatsapp_config_id,
        params.actorUserId ?? null,
        params.isAutoResume ? 'auto_resume' : 'manual_resume',
        params.source ?? (params.isAutoResume ? 'auto_resume' : 'manual_dashboard'),
      ]
    );

    return true;
  };

  if (params.client) return run(params.client);
  return withTenantTransaction(
    { accountId: params.accountId, userId: params.actorUserId ?? null },
    run
  );
}

/**
 * Evaluates whether a conversation in human takeover is eligible for
 * automatic AI resume upon a new incoming customer message.
 * NEVER overrides manual pauses, escalation locks, customer opt-outs,
 * or owner-disabled AI settings.
 */
export async function evaluateAndApplyAutoResume(params: {
  accountId: string;
  conversationId: string;
  now?: Date;
}): Promise<{ resumed: boolean; reason: string }> {
  const now = params.now ?? new Date();

  return withTenantTransaction({ accountId: params.accountId }, async (client) => {
    const res = await client.query<{
      human_takeover_active: boolean;
      ai_autoreply_disabled: boolean;
      manual_pause: boolean;
      escalation_locked: boolean;
      ai_handover_reason: string | null;
      ai_resume_at: string | null;
      whatsapp_config_id: string | null;
      contact_opted_out: boolean;
      global_reply_mode: string | null;
      global_control_mode: string | null;
      number_control_mode: string | null;
      agent_is_active: boolean | null;
      agent_archived_at: string | null;
    }>(
      `SELECT COALESCE(c.human_takeover_active, false) AS human_takeover_active,
              COALESCE(c.ai_autoreply_disabled, false) AS ai_autoreply_disabled,
              COALESCE(c.manual_pause, false) AS manual_pause,
              COALESCE(c.escalation_locked, false) AS escalation_locked,
              c.ai_handover_reason,
              c.ai_resume_at::text AS ai_resume_at,
              c.whatsapp_config_id,
              COALESCE(ct.opted_out, false) AS contact_opted_out,
              ac.reply_mode AS global_reply_mode,
              ac.ai_control_mode AS global_control_mode,
              wc.ai_control_mode AS number_control_mode,
              ag.is_active AS agent_is_active,
              ag.archived_at::text AS agent_archived_at
       FROM public.conversations c
       LEFT JOIN public.contacts ct ON ct.id = c.contact_id
       LEFT JOIN public.whatsapp_config wc ON wc.id = c.whatsapp_config_id
       LEFT JOIN public.ai_agents ag ON ag.id = c.ai_agent_id
       LEFT JOIN public.ai_configs ac
         ON ac.account_id = c.account_id
        AND (ac.whatsapp_config_id = c.whatsapp_config_id OR ac.whatsapp_config_id IS NULL)
       WHERE c.id = $1 AND c.account_id = $2
       ORDER BY (ac.whatsapp_config_id = c.whatsapp_config_id) DESC NULLS LAST
       LIMIT 1
       FOR UPDATE OF c`,
      [params.conversationId, params.accountId]
    );

    const row = res.rows[0];
    if (!row) return { resumed: false, reason: 'not_found' };
    if (!row.human_takeover_active && !row.ai_autoreply_disabled) {
      return { resumed: false, reason: 'already_active' };
    }
    if (row.manual_pause) {
      return { resumed: false, reason: 'manual_pause_locked' };
    }
    if (row.escalation_locked || Boolean(row.ai_handover_reason)) {
      return { resumed: false, reason: 'escalation_locked' };
    }
    if (row.contact_opted_out) {
      return { resumed: false, reason: 'customer_opted_out' };
    }
    if (
      row.global_reply_mode === 'disabled' ||
      row.global_control_mode === 'ai_disabled' ||
      row.number_control_mode === 'ai_disabled'
    ) {
      return { resumed: false, reason: 'owner_disabled_ai' };
    }
    if (row.agent_is_active === false || Boolean(row.agent_archived_at)) {
      return { resumed: false, reason: 'disabled_agent' };
    }
    if (!row.ai_resume_at) {
      return { resumed: false, reason: 'manual_resume_only' };
    }

    const resumeAtMs = new Date(row.ai_resume_at).getTime();
    if (!Number.isFinite(resumeAtMs) || resumeAtMs > now.getTime()) {
      return { resumed: false, reason: 'timer_not_expired' };
    }

    await resumeAiForConversation({
      accountId: params.accountId,
      conversationId: params.conversationId,
      isAutoResume: true,
      source: 'auto_resume',
      client,
    });

    return { resumed: true, reason: 'inactivity_timer_elapsed' };
  });
}
