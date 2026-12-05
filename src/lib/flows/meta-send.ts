import { query, withTenantTransaction } from '@/lib/db/pool';
import {
  type InteractiveButton,
  type InteractiveListSection,
  type MediaKind,
} from '@/lib/whatsapp/meta-api';
import {
  assertProviderCapability,
  ensureProvidersRegistered,
  isProviderEnabledForWorkspace,
  requireProviderAdapter,
  type MessagingConnectionContext,
  type ProviderKey,
  type UniversalConnectionMethod,
} from '@/lib/messaging';
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { assertConversationInAccount } from '@/lib/whatsapp/conversation-scope';
import { checkOutboundAutomationSafety } from '@/lib/ai/reply-eligibility';
import { isConnectionEligibleForMessaging } from '@/lib/whatsapp/embedded-signup';
import { getT } from '@/lib/i18n/translate';

const t = getT('LibErrors');

export async function loadAccountMetaCredentials(
  accountId: string,
  whatsappConfigId?: string | null
): Promise<{
  phoneNumberId: string;
  accessToken: string;
  whatsappConfigId?: string;
  providerKey: ProviderKey;
  adapterCtx: MessagingConnectionContext;
}> {
  const { rows } = await query<{
    id?: string;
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
    whatsappConfigId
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
    whatsappConfigId ? [accountId, whatsappConfigId] : [accountId]
  );
  const config = rows[0];
  if (!config) {
    throw new Error(t('send.notConfigured'));
  }
  const eligibility = isConnectionEligibleForMessaging(config);
  if (!eligibility.eligible) {
    if (eligibility.reason === 'token_expired') {
      throw new Error('WhatsApp access token has expired. Please reconnect this number.');
    }
    if (eligibility.reason === 'connection_disabled') {
      throw new Error('WhatsApp connection is disabled.');
    }
    throw new Error(`WhatsApp connection is not ready for messaging (state: ${eligibility.reason}).`);
  }
  const providerKey = (config.provider_key ?? 'meta_cloud') as ProviderKey;
  const providerEnabled = await isProviderEnabledForWorkspace({
    accountId,
    providerKey,
  });
  if (!providerEnabled) {
    throw new Error(`Messaging provider "${providerKey}" is currently disabled for this workspace.`);
  }
  const decryptedToken = decrypt(config.access_token);
  return {
    phoneNumberId: config.phone_number_id,
    accessToken: decryptedToken,
    whatsappConfigId: config.id,
    providerKey,
    adapterCtx: {
      accountId,
      whatsappConfigId: config.id ?? '',
      providerKey,
      connectionMethod: (config.connection_method ?? 'manual') as UniversalConnectionMethod,
      phoneNumberId: config.phone_number_id,
      wabaId: config.waba_id ?? null,
      accessToken: decryptedToken,
      displayPhoneNumber: null,
      displayName: null,
      externalSessionRef: config.external_session_ref ?? null,
    },
  };
}

async function resolveSendPrerequisites(
  accountId: string,
  conversationId: string,
  contactId: string
) {
  const { rows: contactRows } = await query<{
    id: string;
    phone: string;
    wa_user_id: string | null;
  }>(
    `SELECT id, phone, wa_user_id
     FROM public.contacts
     WHERE id = $1 AND account_id = $2
     LIMIT 1`,
    [contactId, accountId]
  );
  const contact = contactRows[0];
  if (!contact) {
    throw new Error(t('send.contactNotFound'));
  }

  await assertConversationInAccount(conversationId, accountId);

  const { rows: convCfgRows } = await query<{ whatsapp_config_id: string | null }>(
    `SELECT whatsapp_config_id FROM public.conversations WHERE id = $1 AND account_id = $2 LIMIT 1`,
    [conversationId, accountId]
  );
  const convWhatsappConfigId = convCfgRows[0]?.whatsapp_config_id ?? null;

  const sendTarget = resolveContactSendTarget(contact);
  if (!sendTarget) {
    throw new Error(
      t('send.noWhatsAppAddress', { phone: contact.phone || t('send.none') })
    );
  }

  const creds = await loadAccountMetaCredentials(accountId, convWhatsappConfigId);
  return { contact, sendTarget, ...creds };
}

async function sendWithPhoneRetry(
  sendTarget: { target: string; isPhone: boolean },
  attempt: (phone: string) => Promise<string>
): Promise<{ waMessageId: string; workingPhone: string }> {
  const variants = sendTarget.isPhone
    ? phoneVariants(sendTarget.target)
    : [sendTarget.target];
  let workingPhone = sendTarget.target;
  let waMessageId = '';
  let lastError: unknown = null;
  for (const v of variants) {
    try {
      waMessageId = await attempt(v);
      workingPhone = v;
      lastError = null;
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!isRecipientNotAllowedError(msg)) throw err;
      lastError = err;
    }
  }
  if (lastError) throw lastError;
  return { waMessageId, workingPhone };
}

async function persistBotMessage(params: {
  accountId: string;
  whatsappConfigId?: string | null;
  conversationId: string;
  contactId: string;
  isPhone: boolean;
  sanitizedTarget: string;
  workingPhone: string;
  contentType: string;
  contentText: string | null;
  interactivePayload?: InteractiveMessagePayload | null;
  waMessageId: string;
  preview: string;
  aiGenerated?: boolean;
}): Promise<void> {
  await withTenantTransaction({ accountId: params.accountId }, async (client) => {
    if (params.isPhone && params.workingPhone !== params.sanitizedTarget) {
      await client.query(
        `UPDATE public.contacts SET phone = $1 WHERE id = $2 AND account_id = $3`,
        [params.workingPhone, params.contactId, params.accountId]
      );
    }

    try {
      await client.query(
        `INSERT INTO public.messages (
           conversation_id, whatsapp_config_id, sender_type, content_type, content_text,
           interactive_payload, message_id, status, ai_generated
         ) VALUES ($1, $2, 'bot', $3, $4, $5::jsonb, $6, 'sent', $7)`,
        [
          params.conversationId,
          params.whatsappConfigId ?? null,
          params.contentType,
          params.contentText,
          params.interactivePayload
            ? JSON.stringify(params.interactivePayload)
            : null,
          params.waMessageId,
          params.aiGenerated ?? false,
        ]
      );
    } catch (msgErr) {
      throw new Error(
        t('send.dbInsertFailed', {
          message: msgErr instanceof Error ? msgErr.message : String(msgErr),
        })
      );
    }

    await client.query(
      `UPDATE public.conversations
       SET last_message_text = $1,
           last_message_at = now(),
           updated_at = now()
       WHERE id = $2 AND account_id = $3`,
      [params.preview, params.conversationId, params.accountId]
    );
  });
}

interface SendTextEngineArgs {
  accountId: string;
  userId: string;
  conversationId: string;
  contactId: string;
  text: string;
  aiGenerated?: boolean;
}

export async function engineSendText(
  args: SendTextEngineArgs
): Promise<{ whatsapp_message_id: string }> {
  const { contact, sendTarget, whatsappConfigId, providerKey, adapterCtx } =
    await resolveSendPrerequisites(
      args.accountId,
      args.conversationId,
      args.contactId
    );

  if (!args.aiGenerated) {
    const safety = await checkOutboundAutomationSafety({
      accountId: args.accountId,
      contactPhone: contact.phone,
    });
    if (!safety.allowed) {
      throw new Error(`Outbound automation blocked (${safety.reason ?? 'safety_policy'})`);
    }
  }

  ensureProvidersRegistered();
  const adapter = requireProviderAdapter(providerKey);

  const { waMessageId, workingPhone } = await sendWithPhoneRetry(
    sendTarget,
    async (phone) => {
      const r = await adapter.sendText(adapterCtx, {
        to: phone,
        text: args.text,
      });
      return r.externalMessageId;
    }
  );

  await persistBotMessage({
    accountId: args.accountId,
    whatsappConfigId: whatsappConfigId ?? null,
    conversationId: args.conversationId,
    contactId: contact.id,
    isPhone: sendTarget.isPhone,
    sanitizedTarget: sendTarget.target,
    workingPhone,
    contentType: 'text',
    contentText: args.text,
    waMessageId,
    preview: args.text,
    aiGenerated: args.aiGenerated,
  });

  return { whatsapp_message_id: waMessageId };
}

interface SendMediaEngineArgs {
  accountId: string;
  userId: string;
  conversationId: string;
  contactId: string;
  kind: MediaKind;
  link: string;
  caption?: string;
  filename?: string;
  aiGenerated?: boolean;
}

export async function engineSendMedia(
  args: SendMediaEngineArgs
): Promise<{ whatsapp_message_id: string }> {
  const { contact, sendTarget, whatsappConfigId, providerKey, adapterCtx } =
    await resolveSendPrerequisites(
      args.accountId,
      args.conversationId,
      args.contactId
    );

  if (!args.aiGenerated) {
    const safety = await checkOutboundAutomationSafety({
      accountId: args.accountId,
      contactPhone: contact.phone,
    });
    if (!safety.allowed) {
      throw new Error(`Outbound automation blocked (${safety.reason ?? 'safety_policy'})`);
    }
  }

  ensureProvidersRegistered();
  const adapter = requireProviderAdapter(providerKey);
  assertProviderCapability(adapter, 'supportsMediaSend');

  const { waMessageId, workingPhone } = await sendWithPhoneRetry(
    sendTarget,
    async (phone) => {
      const r = await adapter.sendMedia!(adapterCtx, {
        to: phone,
        kind: args.kind,
        mediaUrl: args.link,
        caption: args.caption,
        filename: args.filename,
      });
      return r.externalMessageId;
    }
  );

  const preview = args.caption?.trim() || `[${args.kind}]`;
  await persistBotMessage({
    accountId: args.accountId,
    whatsappConfigId: whatsappConfigId ?? null,
    conversationId: args.conversationId,
    contactId: contact.id,
    isPhone: sendTarget.isPhone,
    sanitizedTarget: sendTarget.target,
    workingPhone,
    contentType: args.kind,
    contentText: args.caption ?? null,
    waMessageId,
    preview,
  });

  return { whatsapp_message_id: waMessageId };
}

interface SendInteractiveButtonsEngineArgs {
  accountId: string;
  userId: string;
  conversationId: string;
  contactId: string;
  bodyText: string;
  buttons: InteractiveButton[];
  headerText?: string;
  footerText?: string;
}

interface SendInteractiveListEngineArgs {
  accountId: string;
  userId: string;
  conversationId: string;
  contactId: string;
  bodyText: string;
  buttonLabel: string;
  sections: InteractiveListSection[];
  headerText?: string;
  footerText?: string;
}

export async function engineSendInteractiveButtons(
  args: SendInteractiveButtonsEngineArgs
): Promise<{ whatsapp_message_id: string }> {
  return sendInteractiveViaMeta({ ...args, kind: 'buttons' });
}

export async function engineSendInteractiveList(
  args: SendInteractiveListEngineArgs
): Promise<{ whatsapp_message_id: string }> {
  return sendInteractiveViaMeta({ ...args, kind: 'list' });
}

type SendInput =
  | (SendInteractiveButtonsEngineArgs & { kind: 'buttons' })
  | (SendInteractiveListEngineArgs & { kind: 'list' });

async function sendInteractiveViaMeta(
  input: SendInput
): Promise<{ whatsapp_message_id: string }> {
  const { contact, sendTarget, whatsappConfigId, providerKey, adapterCtx } =
    await resolveSendPrerequisites(
      input.accountId,
      input.conversationId,
      input.contactId
    );

  ensureProvidersRegistered();
  const adapter = requireProviderAdapter(providerKey);
  assertProviderCapability(adapter, 'supportsInteractiveMessages');

  const interactivePayload: InteractiveMessagePayload =
    input.kind === 'buttons'
      ? {
          kind: 'buttons',
          body: input.bodyText,
          header: input.headerText,
          footer: input.footerText,
          buttons: input.buttons,
        }
      : {
          kind: 'list',
          body: input.bodyText,
          button_label: input.buttonLabel,
          header: input.headerText,
          footer: input.footerText,
          sections: input.sections,
        };

  const { waMessageId, workingPhone } = await sendWithPhoneRetry(
    sendTarget,
    async (phone) => {
      const r = await adapter.sendInteractive!(adapterCtx, {
        to: phone,
        payload: interactivePayload as unknown as Record<string, unknown>,
      });
      return r.externalMessageId;
    }
  );

  const preview = input.bodyText;

  await persistBotMessage({
    accountId: input.accountId,
    whatsappConfigId: whatsappConfigId ?? null,
    conversationId: input.conversationId,
    contactId: contact.id,
    isPhone: sendTarget.isPhone,
    sanitizedTarget: sendTarget.target,
    workingPhone,
    contentType: 'interactive',
    contentText: input.bodyText,
    interactivePayload,
    waMessageId,
    preview: input.bodyText,
  });

  return { whatsapp_message_id: waMessageId };
}
