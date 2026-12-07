import { query } from '@/lib/db/pool';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import {
  activateHumanTakeover,
  isHistoricalOrStaleEcho,
} from '@/lib/ai/takeover';

export interface BusinessEchoPayload {
  id?: string;
  to?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
}

export interface ProcessBusinessEchoResult {
  status:
    | 'ignored_invalid'
    | 'ignored_duplicate_or_api_message'
    | 'synced_historical_no_takeover'
    | 'takeover_activated'
    | 'takeover_extended';
  conversationId?: string;
  aiResumeAt?: string | null;
  cancelledQueued?: number;
}

/**
 * Persist an outbound message sent from the business's WhatsApp Business App
 * or supported linked device (Coexistence `smb_message_echoes`).
 *
 * - Deduplicates by `message_id` (`wamid`) so Cloud API / AI messages and
 *   duplicate webhook deliveries NEVER trigger false human takeover.
 * - Ignores historical/stale/out-of-order echoes for takeover activation.
 * - Does NOT guess individual employee identity because `smb_message_echoes`
 *   only identifies the business phone number, not the specific linked device user.
 */
export async function processBusinessEcho(
  echo: BusinessEchoPayload,
  accountId: string,
  configOwnerUserId: string,
  whatsappConfigId: string,
  options?: { now?: Date; maxEchoAgeMs?: number }
): Promise<ProcessBusinessEchoResult> {
  const recipientRaw = typeof echo.to === 'string' ? echo.to.trim() : '';
  const wamid = typeof echo.id === 'string' ? echo.id.trim() : '';
  if (!recipientRaw || !wamid) {
    return { status: 'ignored_invalid' };
  }

  const normalizedPhone = normalizePhone(recipientRaw) || recipientRaw;
  const contactRes = await query<{ id: string }>(
    `SELECT id FROM public.contacts
     WHERE account_id = $1 AND phone = $2
     LIMIT 1`,
    [accountId, normalizedPhone]
  );

  let contactId = contactRes.rows[0]?.id;
  if (!contactId) {
    const ins = await query<{ id: string }>(
      `INSERT INTO public.contacts (account_id, user_id, name, phone, primary_whatsapp_config_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [accountId, configOwnerUserId, normalizedPhone, normalizedPhone, whatsappConfigId]
    );
    contactId = ins.rows[0].id;
  }

  let conversationId: string;
  let lastHumanReplyAt: string | null = null;
  let lastAiResumedAt: string | null = null;
  let connectedAt: string | null = null;
  const existingConv = await query<{
    id: string;
    last_human_reply_at: string | null;
    last_ai_resumed_at?: string | null;
    connected_at?: string | null;
  }>(
    `SELECT c.id,
            c.last_human_reply_at::text AS last_human_reply_at,
            c.last_ai_resumed_at::text AS last_ai_resumed_at,
            wc.connected_at::text AS connected_at
     FROM public.conversations c
     LEFT JOIN public.whatsapp_config wc ON wc.id = c.whatsapp_config_id
     WHERE c.account_id = $1 AND c.contact_id = $2 AND c.whatsapp_config_id = $3
     LIMIT 1`,
    [accountId, contactId, whatsappConfigId]
  ).catch(async () =>
    query<{
      id: string;
      last_human_reply_at: string | null;
      last_ai_resumed_at?: string | null;
      connected_at?: string | null;
    }>(
      `SELECT id, last_human_reply_at::text AS last_human_reply_at
       FROM public.conversations
       WHERE account_id = $1 AND contact_id = $2 AND whatsapp_config_id = $3
       LIMIT 1`,
      [accountId, contactId, whatsappConfigId]
    )
  );

  if (existingConv.rows[0]) {
    conversationId = existingConv.rows[0].id;
    lastHumanReplyAt = existingConv.rows[0].last_human_reply_at;
    lastAiResumedAt = existingConv.rows[0].last_ai_resumed_at ?? null;
    connectedAt = existingConv.rows[0].connected_at ?? null;
  } else {
    const createdConv = await query<{ id: string }>(
      `INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [accountId, configOwnerUserId, contactId, whatsappConfigId]
    );
    conversationId = createdConv.rows[0].id;
  }

  const contentType = echo.type || 'text';
  const contentText = echo.text?.body ?? `[${contentType}]`;
  const sentAt = echo.timestamp
    ? new Date(Number(echo.timestamp) * 1000).toISOString()
    : new Date().toISOString();

  const insertedMsg = await query<{ id: string }>(
    `INSERT INTO public.messages (
       conversation_id, whatsapp_config_id, sender_type, content_type,
       content_text, message_id, status, created_at
     ) VALUES ($1, $2, 'agent', $3, $4, $5, 'sent', $6)
     ON CONFLICT (message_id) WHERE message_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [conversationId, whatsappConfigId, contentType, contentText, wamid, sentAt]
  );

  // If 0 rows were inserted, this message was already sent via Cloud API / AI
  // or is a duplicate webhook delivery — do NOT treat it as a new human reply.
  if (insertedMsg.rows.length === 0) {
    return {
      status: 'ignored_duplicate_or_api_message',
      conversationId,
    };
  }

  await query(
    `UPDATE public.conversations
     SET last_message_text = CASE
           WHEN last_message_at IS NULL OR last_message_at <= $2::timestamptz THEN $1
           ELSE last_message_text
         END,
         last_message_at = GREATEST(COALESCE(last_message_at, $2::timestamptz), $2::timestamptz),
         updated_at = now()
     WHERE id = $3 AND account_id = $4`,
    [contentText, sentAt, conversationId, accountId]
  );

  if (
    isHistoricalOrStaleEcho({
      sentAtIso: sentAt,
      connectedAtIso: connectedAt,
      lastAiResumedAtIso: lastAiResumedAt,
      lastHumanReplyAt,
      now: options?.now,
      maxEchoAgeMs: options?.maxEchoAgeMs,
    })
  ) {
    return {
      status: 'synced_historical_no_takeover',
      conversationId,
    };
  }

  const takeover = await activateHumanTakeover({
    accountId,
    conversationId,
    whatsappConfigId,
    source: 'whatsapp_business_app',
    actorUserId: null, // Echoes identify business number, not individual employee on linked device
    sentAtIso: sentAt,
    details: {
      wamid,
      contentType,
      attribution: 'business_number_echo',
    },
  });

  return {
    status: takeover.extended ? 'takeover_extended' : 'takeover_activated',
    conversationId,
    aiResumeAt: takeover.aiResumeAt,
    cancelledQueued: takeover.cancelledQueued,
  };
}
