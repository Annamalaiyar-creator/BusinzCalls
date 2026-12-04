import { query } from '@/lib/db/pool';

export type AiReplyLogStatus =
  | 'processing'
  | 'sent'
  | 'skipped'
  | 'failed'
  | 'handoff';

export interface AiReplyLogEntry {
  accountId: string;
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
 * Atomically claim an incoming message for AI auto-reply processing.
 * Uses the partial unique index on (account_id, incoming_message_id)
 * WHERE reply_status IN ('processing', 'sent') so concurrent webhook
 * retries cannot both enter AI generation or send duplicate replies.
 */
export async function claimIncomingAiReplyLog(entry: {
  accountId: string;
  whatsappConfigId?: string | null;
  conversationId: string;
  contactId?: string | null;
  incomingMessageId?: string | null;
  provider?: string | null;
  model?: string | null;
}): Promise<{ claimed: boolean; claimId: string | null }> {
  try {
    const { rows } = await query<{ id: string }>(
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
      return { claimed: false, claimId: null };
    }
    return { claimed: true, claimId: rows[0].id };
  } catch (err) {
    console.warn(
      '[ai reply logs] claim failed:',
      err instanceof Error ? err.message : err
    );
    return { claimed: true, claimId: null };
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
    await query(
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
  } catch (err) {
    console.warn(
      '[ai reply logs] finalize failed:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Best-effort persistence of AI automatic reply decisions, latency, token
 * usage, and skip/failure reasons into `public.ai_reply_logs`. Never throws.
 */
export async function recordAiReplyLog(entry: AiReplyLogEntry): Promise<void> {
  try {
    await query(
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
  } catch (err) {
    console.warn(
      '[ai reply logs] insert failed:',
      err instanceof Error ? err.message : err
    );
  }
}
