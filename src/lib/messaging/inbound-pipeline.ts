import { query } from '@/lib/db/pool';
import { runServiceQuery } from '@/lib/db/tenant-query';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { reopenClosedConversation } from '@/lib/conversations/reopen';
import { claimFirstInboundMessage } from '@/lib/conversations/first-inbound';
import { applyMessageStatus } from '@/lib/whatsapp/message-status-sync';
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver';
import { resumeAwaitingReply, runAutomationsForTrigger } from '@/lib/automations/engine';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply';
import {
  ensureProvidersRegistered,
  getRegisteredProviderAdapter,
  isProviderEnabledForWorkspace,
} from './index';
import type {
  NormalizedDeliveryStatusEvent,
  NormalizedInboundEvent,
  NormalizedInboundMessageEvent,
} from './types';

export interface InboundProcessSummary {
  processedMessages: number;
  dedupedMessages: number;
  processedStatuses: number;
  skippedEvents: number;
}

async function resolveConnectionForInbound(event: {
  providerKey?: string;
  accountId?: string;
  whatsappConfigId?: string;
  externalConnectionId: string;
}) {
  if (event.whatsappConfigId && event.accountId) {
    const { rows } = await query<{
      id: string;
      account_id: string;
      user_id: string;
      provider_key: string;
      is_active: boolean;
      connection_state: string;
    }>(
      `SELECT wc.id, wc.account_id, wc.user_id,
              COALESCE(to_jsonb(wc)->>'provider_key', 'meta_cloud') AS provider_key,
              COALESCE(wc.is_active, true) AS is_active,
              COALESCE(wc.connection_state, 'connected') AS connection_state
       FROM public.whatsapp_config wc
       WHERE wc.id = $1 AND wc.account_id = $2
       LIMIT 1`,
      [event.whatsappConfigId, event.accountId]
    );
    return rows[0] ?? null;
  }

  const { rows } = await runServiceQuery<{
    id: string;
    account_id: string;
    user_id: string;
    provider_key: string;
    is_active: boolean;
    connection_state: string;
  }>(
    'webhook',
    `SELECT id, account_id, user_id, provider_key, is_active, connection_state
     FROM public.lookup_whatsapp_config_for_webhook($1, $2)`,
    [event.providerKey ?? null, event.externalConnectionId]
  );
  return rows[0] ?? null;
}

async function handleNormalizedMessage(
  event: NormalizedInboundMessageEvent
): Promise<'processed' | 'deduped' | 'skipped'> {
  const conn = await resolveConnectionForInbound(event);
  if (
    !conn ||
    !conn.is_active ||
    ['disconnected', 'token_expired', 'revoked', 'archived'].includes(conn.connection_state)
  ) {
    return 'skipped';
  }

  // Deduplicate by external message_id within workspace/connection
  const { rows: existingMsg } = await query<{ id: string }>(
    `SELECT id FROM public.messages WHERE message_id = $1 LIMIT 1`,
    [event.externalMessageId]
  );
  if (existingMsg.length > 0) {
    return 'deduped';
  }

  const normalizedPhone = normalizePhone(event.fromPhone) || event.fromPhone;
  const waUserId = event.fromExternalUserId ?? normalizedPhone;

  let contact = await findExistingContact(conn.account_id, normalizedPhone);
  let contactCreated = false;
  if (!contact) {
    try {
      const ins = await query<{ id: string; phone: string; name: string | null }>(
        `INSERT INTO public.contacts (
           account_id, user_id, phone, wa_user_id, name
         ) VALUES ($1, $2, $3, $4, $5)
         RETURNING id, phone, name`,
        [
          conn.account_id,
          conn.user_id,
          normalizedPhone,
          waUserId,
          event.contactName || normalizedPhone,
        ]
      );
      contact = {
        id: ins.rows[0].id,
        phone: ins.rows[0].phone,
        wa_user_id: waUserId,
        name: ins.rows[0].name,
      };
      contactCreated = true;
    } catch (err) {
      if (isUniqueViolation(err)) {
        contact = await findExistingContact(conn.account_id, normalizedPhone);
      } else {
        throw err;
      }
    }
  }
  if (!contact) return 'skipped';

  // Find or create conversation scoped to (account_id, contact_id, whatsapp_config_id)
  const { rows: convRows } = await query<{
    id: string;
    status: string;
    first_inbound_at: string | null;
  }>(
    `SELECT id, status, first_inbound_at::text
     FROM public.conversations
     WHERE account_id = $1
       AND contact_id = $2
       AND whatsapp_config_id = $3
     ORDER BY updated_at DESC
     LIMIT 1`,
    [conn.account_id, contact.id, conn.id]
  );

  let conversationId = convRows[0]?.id;
  let firstInboundAt = convRows[0]?.first_inbound_at ?? null;
  let conversationCreated = false;
  if (!conversationId) {
    const insConv = await query<{ id: string }>(
      `INSERT INTO public.conversations (
         account_id, user_id, contact_id, whatsapp_config_id, status, last_inbound_at
       ) VALUES ($1, $2, $3, $4, 'open', $5)
       RETURNING id`,
      [conn.account_id, conn.user_id, contact.id, conn.id, event.timestampIso]
    );
    conversationId = insConv.rows[0].id;
    firstInboundAt = null;
    conversationCreated = true;
  } else if (convRows[0].status === 'closed') {
    await reopenClosedConversation({
      id: conversationId,
      status: convRows[0].status,
    });
  }

  const preview = event.textBody || `[${event.contentType}]`;
  const { rows: msgRows } = await query<{ id: string }>(
    `INSERT INTO public.messages (
       conversation_id, whatsapp_config_id, sender_type, content_type,
       content_text, media_url, media_type,
       message_id, status, created_at
     ) VALUES ($1, $2, 'customer', $3, $4, $5, $6, $7, 'delivered', $8)
     ON CONFLICT (message_id) WHERE message_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [
      conversationId,
      conn.id,
      event.contentType,
      event.textBody ?? null,
      event.mediaUrl ?? null,
      event.mediaMimeType ?? null,
      event.externalMessageId,
      event.timestampIso,
    ]
  );

  if (msgRows.length === 0) {
    return 'deduped';
  }
  const savedMessageId = msgRows[0].id;

  await query(
    `UPDATE public.conversations
     SET last_message_text = $1,
         last_message_at = $2,
         last_inbound_at = $2,
         unread_count = COALESCE(unread_count, 0) + 1,
         updated_at = now()
     WHERE id = $3 AND account_id = $4`,
    [preview, event.timestampIso, conversationId, conn.account_id]
  );

  const isFirstInboundMessage = await claimFirstInboundMessage(
    { id: conversationId, first_inbound_at: firstInboundAt },
    event.timestampIso
  ).catch(() => false);

  if (conversationCreated) {
    await dispatchWebhookEvent(conn.account_id, 'conversation.created', {
      conversation_id: conversationId,
      contact_id: contact.id,
      whatsapp_config_id: conn.id,
      provider_key: conn.provider_key,
    }).catch(() => {});
  }

  await dispatchWebhookEvent(conn.account_id, 'message.received', {
    message_id: savedMessageId,
    external_message_id: event.externalMessageId,
    conversation_id: conversationId,
    contact_id: contact.id,
    contact_created: contactCreated,
    whatsapp_config_id: conn.id,
    provider_key: conn.provider_key,
    content_type: event.contentType,
    text: event.textBody ?? null,
  }).catch(() => {});

  const { checkCompanyOutboundEligibility } = await import('@/lib/entitlements/service');
  const outboundEligibility = await checkCompanyOutboundEligibility(conn.account_id);
  if (!outboundEligibility.allowed) {
    return 'processed';
  }

  const text = event.textBody ?? '';
  const resumed = await resumeAwaitingReply({
    accountId: conn.account_id,
    contactId: contact.id,
    context: {
      message_text: text,
      conversation_id: conversationId,
    },
  }).catch(() => false);

  if (!resumed) {
    await dispatchInboundToFlows({
      accountId: conn.account_id,
      userId: conn.user_id,
      conversationId,
      contactId: contact.id,
      isFirstInboundMessage,
      message: {
        kind: 'text',
        text,
        meta_message_id: event.externalMessageId,
      },
    }).catch(() => {});

    await runAutomationsForTrigger({
      accountId: conn.account_id,
      triggerType: 'keyword_match',
      contactId: contact.id,
      context: {
        message_text: text,
        conversation_id: conversationId,
      },
    }).catch(() => {});

    ensureProvidersRegistered();
    const adapter = getRegisteredProviderAdapter(conn.provider_key);
    const providerEnabled = await isProviderEnabledForWorkspace({
      accountId: conn.account_id,
      userId: conn.user_id,
      providerKey: conn.provider_key,
    }).catch(() => false);
    if (providerEnabled && adapter?.capabilities.supportsAiAutoReply) {
      await dispatchInboundToAiReply({
        accountId: conn.account_id,
        conversationId,
        contactId: contact.id,
        configOwnerUserId: conn.user_id,
        inboundMessageId: savedMessageId,
        contentType: event.contentType,
        whatsappConfigId: conn.id,
      }).catch(() => {});
    }
  }

  return 'processed';
}

async function handleNormalizedStatus(
  event: NormalizedDeliveryStatusEvent
): Promise<'processed' | 'skipped'> {
  const conn = await resolveConnectionForInbound({
    externalConnectionId: event.externalConnectionId,
  });
  if (!conn) return 'skipped';

  await applyMessageStatus(conn.account_id, {
    wamid: event.externalMessageId,
    status: event.status,
    failure:
      event.errorCode !== null && event.errorCode !== undefined
        ? {
            code: event.errorCode,
            title: event.errorTitle || 'Delivery failed',
            details: event.errorDetails ?? null,
          }
        : null,
    statusAt: event.statusAtIso,
  });
  return 'processed';
}

export async function processNormalizedInboundEvents(
  events: NormalizedInboundEvent[]
): Promise<InboundProcessSummary> {
  const summary: InboundProcessSummary = {
    processedMessages: 0,
    dedupedMessages: 0,
    processedStatuses: 0,
    skippedEvents: 0,
  };

  for (const event of events) {
    if (event.kind === 'message') {
      const outcome = await handleNormalizedMessage(event);
      if (outcome === 'processed') summary.processedMessages++;
      else if (outcome === 'deduped') summary.dedupedMessages++;
      else summary.skippedEvents++;
    } else if (event.kind === 'status') {
      await handleNormalizedStatus(event);
      summary.processedStatuses++;
    } else {
      summary.skippedEvents++;
    }
  }

  return summary;
}
