import { query, withTenantTransaction } from '@/lib/db/pool';
import { type MediaKind } from '@/lib/whatsapp/meta-api';
import {
  assertProviderCapability,
  ensureProvidersRegistered,
  isProviderEnabledForWorkspace,
  requireProviderAdapter,
  type MessagingConnectionContext,
  type ProviderKey,
  type UniversalConnectionMethod,
} from '@/lib/messaging';
import {
  validateInteractivePayload,
  interactivePayloadPreviewText,
  type InteractiveMessagePayload,
} from '@/lib/whatsapp/interactive';
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption';
import {
  assertUserCanAccessConnection,
  ConnectionAccessError,
} from '@/lib/whatsapp/connections';
import { isConnectionEligibleForMessaging } from '@/lib/whatsapp/embedded-signup';
import {
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { applyPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync';
import type { MessageTemplate } from '@/types';
import {
  resolveTemplateRow,
  templateBodyParams,
  templateContentText,
  templateHeaderMediaUrl,
} from '@/lib/whatsapp/template-body';

export const MEDIA_KINDS = ['image', 'video', 'document', 'audio'] as const;
export const VALID_MESSAGE_TYPES = [
  'text',
  'template',
  'interactive',
  ...MEDIA_KINDS,
] as const;

export class SendMessageError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'SendMessageError';
    this.code = code;
    this.status = status;
  }
}

export interface SendMessageParams {
  conversationId: string;
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  filename?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
  templateParams?: string[];
  templateMessageParams?: unknown;
  interactivePayload?: InteractiveMessagePayload | null;
  replyToMessageId?: string | null;
  senderId?: string | null;
  whatsappConfigId?: string | null;
  userId?: string | null;
  role?: string | null;
}

export interface SendMessageResult {
  messageId: string;
  whatsappMessageId: string;
}

export function validateSendMessageParams(params: {
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  templateName?: string | null;
  interactivePayload?: InteractiveMessagePayload | null;
}): void {
  const {
    messageType,
    contentText,
    mediaUrl,
    templateName,
    interactivePayload,
  } = params;

  if (!messageType) {
    throw new SendMessageError('bad_request', 'message_type is required', 400);
  }

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  if (!(VALID_MESSAGE_TYPES as readonly string[]).includes(messageType)) {
    throw new SendMessageError(
      'bad_request',
      `Unsupported message_type "${messageType}"`,
      400
    );
  }

  if (messageType === 'text' && !contentText) {
    throw new SendMessageError(
      'bad_request',
      'content_text is required for text messages',
      400
    );
  }

  if (messageType === 'template' && !templateName) {
    throw new SendMessageError(
      'bad_request',
      'template_name is required for template messages',
      400
    );
  }

  if (messageType === 'interactive') {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      throw new SendMessageError('bad_request', result.error, 400);
    }
  }

  if (isMediaKind && !mediaUrl) {
    throw new SendMessageError(
      'bad_request',
      `media_url is required for ${messageType} messages`,
      400
    );
  }

  if (
    isMediaKind &&
    messageType !== 'audio' &&
    typeof contentText === 'string' &&
    contentText.length > 1024
  ) {
    throw new SendMessageError(
      'bad_request',
      'Caption exceeds the 1024-character limit',
      400
    );
  }
}

export async function sendMessageToConversation(
  accountId: string,
  params: SendMessageParams
): Promise<SendMessageResult> {
  const {
    conversationId,
    messageType,
    contentText,
    mediaUrl,
    filename,
    templateName,
    templateLanguage,
    senderId,
    templateParams,
    templateMessageParams,
    interactivePayload,
    replyToMessageId,
    whatsappConfigId,
    userId,
    role,
  } = params;

  if (!conversationId) {
    throw new SendMessageError(
      'bad_request',
      'conversation_id is required',
      400
    );
  }

  validateSendMessageParams({
    messageType,
    contentText,
    mediaUrl,
    templateName,
    interactivePayload,
  });

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  const { rows: convRows } = await query<{
    id: string;
    whatsapp_config_id: string | null;
    contact_id: string;
    contact_phone: string | null;
    contact_wa_user_id: string | null;
  }>(
    `SELECT c.id, c.whatsapp_config_id,
            ct.id AS contact_id, ct.phone AS contact_phone, ct.wa_user_id AS contact_wa_user_id
     FROM public.conversations c
     INNER JOIN public.contacts ct ON ct.id = c.contact_id
     WHERE c.id = $1 AND c.account_id = $2
     LIMIT 1`,
    [conversationId, accountId]
  );

  const conv = convRows[0];
  if (!conv) {
    throw new SendMessageError('not_found', 'Conversation not found', 404);
  }

  const contact = {
    id: conv.contact_id,
    phone: conv.contact_phone,
    wa_user_id: conv.contact_wa_user_id,
  };

  const resolvedTarget = resolveContactSendTarget(contact);
  if (!resolvedTarget) {
    throw new SendMessageError(
      'bad_request',
      contact?.phone
        ? 'Invalid phone number format'
        : 'Contact has no phone number or WhatsApp user ID',
      400
    );
  }
  const sendTarget = resolvedTarget.target;
  const hasValidPhone = resolvedTarget.isPhone;
  const sanitizedPhone = hasValidPhone ? sendTarget : '';

  if (whatsappConfigId && conv.whatsapp_config_id && whatsappConfigId !== conv.whatsapp_config_id) {
    throw new SendMessageError(
      'connection_mismatch',
      'WhatsApp connection does not match this conversation.',
      409
    );
  }

  const explicitConfigId = whatsappConfigId ?? conv.whatsapp_config_id;
  const { rows: configRows } = await query<{
    id: string;
    phone_number_id: string;
    waba_id?: string | null;
    access_token: string;
    is_active?: boolean;
    connection_state?: string | null;
    token_expires_at?: string | null;
    provider_key?: string | null;
    connection_method?: string | null;
    external_session_ref?: string | null;
  }>(
    explicitConfigId
      ? `SELECT wc.id, wc.phone_number_id, wc.waba_id, wc.access_token,
                COALESCE(wc.is_active, true) AS is_active,
                COALESCE(wc.connection_state, 'connected') AS connection_state,
                wc.token_expires_at::text,
                COALESCE(to_jsonb(wc)->>'provider_key', 'meta_cloud') AS provider_key,
                COALESCE(to_jsonb(wc)->>'connection_method', 'manual') AS connection_method,
                to_jsonb(wc)->>'external_session_ref' AS external_session_ref
         FROM public.whatsapp_config wc
         WHERE wc.account_id = $1 AND wc.id = $2
         LIMIT 1`
      : `SELECT wc.id, wc.phone_number_id, wc.waba_id, wc.access_token,
                COALESCE(wc.is_active, true) AS is_active,
                COALESCE(wc.connection_state, 'connected') AS connection_state,
                wc.token_expires_at::text,
                COALESCE(to_jsonb(wc)->>'provider_key', 'meta_cloud') AS provider_key,
                COALESCE(to_jsonb(wc)->>'connection_method', 'manual') AS connection_method,
                to_jsonb(wc)->>'external_session_ref' AS external_session_ref
         FROM public.whatsapp_config wc
         WHERE wc.account_id = $1
           AND COALESCE(wc.is_active, true) = true
           AND COALESCE(wc.connection_state, 'connected') IN ('connected', 'token_expiring')
           AND (wc.token_expires_at IS NULL OR wc.token_expires_at > now())
         ORDER BY wc.is_default DESC, wc.created_at ASC
         LIMIT 1`,
    explicitConfigId ? [accountId, explicitConfigId] : [accountId]
  );

  const config = configRows[0];
  if (!config) {
    throw new SendMessageError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }
  const eligibility = isConnectionEligibleForMessaging(config);
  if (!eligibility.eligible) {
    throw new SendMessageError(
      eligibility.reason === 'token_expired'
        ? 'token_expired'
        : eligibility.reason === 'connection_disabled'
          ? 'connection_disabled'
          : 'connection_not_ready',
      eligibility.reason === 'token_expired'
        ? 'WhatsApp access token has expired. Please reconnect this number.'
        : eligibility.reason === 'connection_disabled'
          ? 'This WhatsApp connection is currently disabled.'
          : `This WhatsApp connection is not ready for messaging (state: ${eligibility.reason}).`,
      403
    );
  }
  if (userId && role && role !== 'owner' && role !== 'admin') {
    try {
      await assertUserCanAccessConnection({
        accountId,
        userId,
        role,
        whatsappConfigId: config.id,
      });
    } catch (err) {
      if (err instanceof ConnectionAccessError) {
        throw new SendMessageError(err.code, err.message, err.status);
      }
      throw err;
    }
  }

  const accessToken = decrypt(config.access_token);

  if (isLegacyFormat(config.access_token)) {
    void query(
      `UPDATE public.whatsapp_config SET access_token = $1 WHERE id = $2`,
      [encrypt(accessToken), config.id]
    ).catch((err) => {
      console.warn(
        '[send-message] access_token GCM upgrade failed:',
        err instanceof Error ? err.message : err
      );
    });
  }

  let contextMessageId: string | undefined;
  if (replyToMessageId) {
    const { rows: parentRows } = await query<{
      message_id: string | null;
    }>(
      `SELECT message_id
       FROM public.messages
       WHERE id = $1 AND conversation_id = $2
       LIMIT 1`,
      [replyToMessageId, conversationId]
    );
    const parent = parentRows[0];
    if (!parent) {
      throw new SendMessageError(
        'bad_request',
        'reply_to_message_id not found in this conversation',
        400
      );
    }
    if (!parent.message_id) {
      console.warn(
        '[send-message] reply target has no Meta message_id; sending without context'
      );
    } else {
      contextMessageId = parent.message_id;
    }
  }

  let templateRow: MessageTemplate | null = null;
  let sendLanguage = templateLanguage || 'en_US';
  if (messageType === 'template' && templateName) {
    const resolved = await resolveTemplateRow(
      accountId,
      templateName,
      templateLanguage
    );
    if (resolved.malformed) {
      throw new SendMessageError(
        'template_malformed',
        'Template row is malformed locally — run "Sync from Meta" in Settings to repair it.',
        500
      );
    }
    templateRow = resolved.row;
    sendLanguage = resolved.language;
  }

  ensureProvidersRegistered();
  const providerKey = (config.provider_key ?? 'meta_cloud') as ProviderKey;
  const providerEnabled = await isProviderEnabledForWorkspace({
    accountId,
    userId,
    providerKey,
  });
  if (!providerEnabled) {
    throw new SendMessageError(
      'provider_disabled',
      `Messaging provider "${providerKey}" is currently disabled for this workspace.`,
      403
    );
  }
  const adapter = requireProviderAdapter(providerKey);
  const adapterCtx: MessagingConnectionContext = {
    accountId,
    whatsappConfigId: config.id,
    providerKey,
    connectionMethod: (config.connection_method ?? 'manual') as UniversalConnectionMethod,
    phoneNumberId: config.phone_number_id,
    wabaId: config.waba_id ?? null,
    accessToken,
    displayPhoneNumber: null,
    displayName: null,
    externalSessionRef: config.external_session_ref ?? null,
  };

  const attempt = async (phone: string): Promise<string> => {
    if (messageType === 'template') {
      assertProviderCapability(adapter, 'supportsCloudTemplates');
      const result = await adapter.sendTemplate!(adapterCtx, {
        to: phone,
        templateName: templateName!,
        language: sendLanguage,
        template: templateRow ?? undefined,
        messageParams: templateMessageParams ?? undefined,
        params: templateParams || [],
        replyToMessageId: contextMessageId ?? null,
      });
      return result.externalMessageId;
    }
    if (isMediaKind) {
      assertProviderCapability(adapter, 'supportsMediaSend');
      const result = await adapter.sendMedia!(adapterCtx, {
        to: phone,
        kind: messageType as MediaKind,
        mediaUrl: mediaUrl!,
        caption: contentText || undefined,
        filename: filename || undefined,
        replyToMessageId: contextMessageId ?? null,
      });
      return result.externalMessageId;
    }
    if (messageType === 'interactive') {
      assertProviderCapability(adapter, 'supportsInteractiveMessages');
      const result = await adapter.sendInteractive!(adapterCtx, {
        to: phone,
        payload: interactivePayload! as unknown as Record<string, unknown>,
        replyToMessageId: contextMessageId ?? null,
      });
      return result.externalMessageId;
    }
    const result = await adapter.sendText(adapterCtx, {
      to: phone,
      text: contentText!,
      replyToMessageId: contextMessageId ?? null,
    });
    return result.externalMessageId;
  };

  let waMessageId = '';
  let workingPhone = sendTarget;
  try {
    const variants = hasValidPhone
      ? phoneVariants(sanitizedPhone)
      : [sendTarget];
    let lastError: unknown = null;

    for (const variant of variants) {
      try {
        waMessageId = await attempt(variant);
        workingPhone = variant;
        lastError = null;
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!isRecipientNotAllowedError(message)) {
          throw err;
        }
        lastError = err;
        console.warn(
          `[send-message] variant "${variant}" rejected by Meta, trying next…`
        );
      }
    }

    if (lastError) throw lastError;
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Unknown Meta API error';
    console.error('[send-message] Meta send failed for all variants:', message);
    throw new SendMessageError('meta_error', `Meta API error: ${message}`, 502);
  }

  const persistedText =
    messageType === 'interactive'
      ? interactivePayload!.body
      : messageType === 'template'
        ? templateContentText(
            templateRow,
            templateBodyParams(templateParams, templateMessageParams),
            contentText
          )
        : (contentText ?? null);

  const persistedMediaUrl =
    messageType === 'template'
      ? templateHeaderMediaUrl(templateRow, templateMessageParams)
      : mediaUrl || null;

  const lastMessageText =
    messageType === 'interactive'
      ? interactivePayloadPreviewText(interactivePayload!)
      : persistedText || `[${messageType}]`;

  const messageId = await withTenantTransaction({ accountId }, async (client) => {
    if (hasValidPhone && workingPhone !== sanitizedPhone) {
      await client.query(
        `UPDATE public.contacts SET phone = $1 WHERE id = $2 AND account_id = $3`,
        [workingPhone, contact.id, accountId]
      );
    }

    let insertedId: string;
    try {
      const res = await client.query<{ id: string }>(
        `INSERT INTO public.messages (
           conversation_id, whatsapp_config_id, sender_type, sender_id, content_type,
           content_text, media_url, template_name, interactive_payload,
           message_id, status, reply_to_message_id
         ) VALUES ($1, $2, 'agent', $3, $4, $5, $6, $7, $8::jsonb, $9, 'sent', $10)
         RETURNING id`,
        [
          conversationId,
          config.id,
          senderId ?? null,
          messageType,
          persistedText,
          persistedMediaUrl,
          templateName || null,
          messageType === 'interactive'
            ? JSON.stringify(interactivePayload)
            : null,
          waMessageId,
          replyToMessageId || null,
        ]
      );
      insertedId = res.rows[0].id;
    } catch (msgError) {
      console.error('[send-message] error inserting sent message:', msgError);
      throw new SendMessageError(
        'db_error',
        `Message sent to Meta but failed to save to DB: ${
          msgError instanceof Error ? msgError.message : String(msgError)
        }`,
        500
      );
    }

    await client.query(
      `UPDATE public.conversations
       SET last_message_text = $1,
           last_message_at = now(),
           updated_at = now()
       WHERE id = $2 AND account_id = $3`,
      [lastMessageText, conversationId, accountId]
    );

    return insertedId;
  });

  await applyPendingMessageStatuses(accountId, waMessageId);

  try {
    await query(
      `UPDATE public.flow_runs
       SET status = 'paused_by_agent',
           ended_at = now(),
           end_reason = 'agent_replied'
       WHERE account_id = $1 AND contact_id = $2 AND status = 'active'`,
      [accountId, contact.id]
    );
  } catch (err) {
    console.error(
      '[flows] pause-on-agent-send threw:',
      err instanceof Error ? err.message : err
    );
  }

  return { messageId, whatsappMessageId: waMessageId };
}
