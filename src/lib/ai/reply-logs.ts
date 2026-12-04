import { query } from '@/lib/db/pool';

export type AiReplyLogStatus = 'sent' | 'skipped' | 'failed' | 'handoff';

export interface AiReplyLogEntry {
  accountId: string;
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
    .replace(/(sk-[a-zA-Z0-9_-]{8,}|gsk_[a-zA-Z0-9_-]{8,}|EAA[a-zA-Z0-9_-]{8,}|Bearer\s+[a-zA-Z0-9._-]+)/gi, '[REDACTED]')
    .slice(0, 500);
}

/**
 * Best-effort persistence of AI automatic reply decisions, latency, token
 * usage, and skip/failure reasons into `public.ai_reply_logs`. Never throws.
 */
export async function recordAiReplyLog(entry: AiReplyLogEntry): Promise<void> {
  try {
    await query(
      `INSERT INTO public.ai_reply_logs (
         account_id, conversation_id, contact_id, incoming_message_id,
         outgoing_message_id, provider, model, response_time_ms,
         prompt_tokens, completion_tokens, total_tokens,
         reply_status, failure_reason, skipped_reason, human_takeover
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        entry.accountId,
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
    console.warn('[ai reply logs] insert failed:', err instanceof Error ? err.message : err);
  }
}
