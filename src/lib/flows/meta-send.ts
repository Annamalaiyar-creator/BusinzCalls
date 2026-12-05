import { query, withTenantTransaction } from '@/lib/db/pool';
import {
  sendInteractiveButtons,
  sendInteractiveList,
  sendMediaMessage,
  sendTextMessage,
  type InteractiveButton,
  type InteractiveListSection,
  type MediaKind,
} from '@/lib/whatsapp/meta-api';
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
): Promise<{ phoneNumberId: string; accessToken: string; whatsappConfigId?: string }> {
  const { rows } = await query<{
    id?: string;
    phone_number_id: string;
    access_token: string;
    is_active?: boolean;
    connection_state?: string | null;
    token_expires_at?: string | null;
  }>(
    whatsappConfigId
      ? `SELECT id, phone_number_id, access_token,
                COALESCE(is_active, true) AS is_active,
                COALESCE(connection_state, 'connected') AS connection_state,
                token_expires_at::text
         FROM public.whatsapp_config
         WHERE account_id = $1 AND id = $2
         LIMIT 1`
      : `SELECT id, phone_number_id, access_token,
                COALESCE(is_active, true) AS is_active,
                COALESCE(connection_state, 'connected') AS connection_state,
                token_expires_at::text
         FROM public.whatsapp_config
         WHERE account_id = $1
           AND COALESCE(is_active, true) = true
           AND COALESCE(connection_state, 'connected') IN ('connected', 'token_expiring')
           AND (token_expires_at IS NULL OR token_expires_at > now())
         ORDER BY is_default DESC, created_at ASC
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
  return {
    phoneNumberId: config.phone_number_id,
    accessToken: decrypt(config.access_token),
    whatsappConfigId: config.id,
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
  const { contact, sendTarget, phoneNumberId, accessToken, whatsappConfigId } =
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

  const { waMessageId, workingPhone } = await sendWithPhoneRetry(
    sendTarget,
    async (phone) => {
      const r = await sendTextMessage({
        phoneNumberId,
        accessToken,
        to: phone,
        text: args.text,
      });
      return r.messageId;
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
  const { contact, sendTarget, phoneNumberId, accessToken, whatsappConfigId } =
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

  const { waMessageId, workingPhone } = await sendWithPhoneRetry(
    sendTarget,
    async (phone) => {
      const r = await sendMediaMessage({
        phoneNumberId,
        accessToken,
        to: phone,
        kind: args.kind,
        link: args.link,
        caption: args.caption,
        filename: args.filename,
      });
      return r.messageId;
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
  const { contact, sendTarget, phoneNumberId, accessToken, whatsappConfigId } =
    await resolveSendPrerequisites(
      input.accountId,
      input.conversationId,
      input.contactId
    );

  const { waMessageId, workingPhone } = await sendWithPhoneRetry(
    sendTarget,
    async (phone) => {
      if (input.kind === 'buttons') {
        const r = await sendInteractiveButtons({
          phoneNumberId,
          accessToken,
          to: phone,
          bodyText: input.bodyText,
          buttons: input.buttons,
          headerText: input.headerText,
          footerText: input.footerText,
        });
        return r.messageId;
      }
      const r = await sendInteractiveList({
        phoneNumberId,
        accessToken,
        to: phone,
        bodyText: input.bodyText,
        buttonLabel: input.buttonLabel,
        sections: input.sections,
        headerText: input.headerText,
        footerText: input.footerText,
      });
      return r.messageId;
    }
  );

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
          header: input.headerText,
          footer: input.footerText,
          button_label: input.buttonLabel,
          sections: input.sections,
        };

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
