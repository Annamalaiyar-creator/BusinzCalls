import {
  assertProviderCapability,
  ensureProvidersRegistered,
  requireProviderAdapter,
} from '@/lib/messaging';
import { query, withTenantTransaction } from '@/lib/db/pool';
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive';
import {
  engineSendInteractiveButtons,
  engineSendInteractiveList,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send';
import {
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { assertConversationInAccount } from '@/lib/whatsapp/conversation-scope';
import {
  resolveTemplateRow,
  templateContentText,
  templateHeaderMediaUrl,
} from '@/lib/whatsapp/template-body';
import { getT } from '@/lib/i18n/translate';

const t = getT('LibErrors');

interface SendTextArgs {
  accountId: string;
  userId: string;
  conversationId: string;
  contactId: string;
  text: string;
}

interface SendTemplateArgs {
  accountId: string;
  userId: string;
  conversationId: string;
  contactId: string;
  templateName: string;
  language?: string;
  params?: string[];
}

export async function engineSendText(
  args: SendTextArgs
): Promise<{ whatsapp_message_id: string }> {
  return sendViaMeta({ ...args, kind: 'text' });
}

export async function engineSendTemplate(
  args: SendTemplateArgs
): Promise<{ whatsapp_message_id: string }> {
  return sendViaMeta({ ...args, kind: 'template' });
}

interface SendInteractiveArgs {
  accountId: string;
  userId: string;
  conversationId: string;
  contactId: string;
  payload: InteractiveMessagePayload;
}

export async function engineSendInteractive(
  args: SendInteractiveArgs
): Promise<{ whatsapp_message_id: string }> {
  const { payload, accountId, userId, conversationId, contactId } = args;
  const common = { accountId, userId, conversationId, contactId };
  if (payload.kind === 'buttons') {
    return engineSendInteractiveButtons({
      ...common,
      bodyText: payload.body,
      headerText: payload.header,
      footerText: payload.footer,
      buttons: payload.buttons,
    });
  }
  return engineSendInteractiveList({
    ...common,
    bodyText: payload.body,
    buttonLabel: payload.button_label,
    headerText: payload.header,
    footerText: payload.footer,
    sections: payload.sections,
  });
}

type SendInput =
  | (SendTextArgs & { kind: 'text' })
  | (SendTemplateArgs & { kind: 'template' });

async function sendViaMeta(
  input: SendInput
): Promise<{ whatsapp_message_id: string }> {
  const { rows: contactRows } = await query<{
    id: string;
    phone: string;
    wa_user_id: string | null;
  }>(
    `SELECT id, phone, wa_user_id
     FROM public.contacts
     WHERE id = $1 AND account_id = $2
     LIMIT 1`,
    [input.contactId, input.accountId]
  );
  const contact = contactRows[0];
  if (!contact) {
    throw new Error(t('send.contactNotFound'));
  }

  await assertConversationInAccount(input.conversationId, input.accountId);

  const { rows: convCfgRows } = await query<{ whatsapp_config_id: string | null }>(
    `SELECT whatsapp_config_id FROM public.conversations WHERE id = $1 AND account_id = $2 LIMIT 1`,
    [input.conversationId, input.accountId]
  );
  const convWhatsappConfigId = convCfgRows[0]?.whatsapp_config_id ?? null;

  const sendTarget = resolveContactSendTarget(contact);
  if (!sendTarget) {
    throw new Error(
      t('send.noWhatsAppAddress', { phone: contact.phone || t('send.none') })
    );
  }
  const sanitized = sendTarget.target;

  const creds = await loadAccountMetaCredentials(input.accountId, convWhatsappConfigId);
  const { whatsappConfigId } = creds;
  const providerKey = creds.providerKey ?? 'meta_cloud';
  const adapterCtx = creds.adapterCtx ?? {
    accountId: input.accountId,
    whatsappConfigId: whatsappConfigId ?? '',
    providerKey,
    connectionMethod: 'manual' as const,
    phoneNumberId: creds.phoneNumberId,
    wabaId: null,
    accessToken: creds.accessToken,
    displayPhoneNumber: null,
    displayName: null,
  };

  const templateRow =
    input.kind === 'template'
      ? (
          await resolveTemplateRow(
            input.accountId,
            input.templateName,
            input.language
          )
        ).row
      : null;

  ensureProvidersRegistered();
  const adapter = requireProviderAdapter(providerKey);

  const attempt = async (phone: string): Promise<string> => {
    if (input.kind === 'template') {
      assertProviderCapability(adapter, 'supportsCloudTemplates');
      const r = await adapter.sendTemplate!(adapterCtx, {
        to: phone,
        templateName: input.templateName,
        language: input.language || 'en_US',
        template: templateRow ?? undefined,
        params: input.params,
      });
      return r.externalMessageId;
    }
    const r = await adapter.sendText(adapterCtx, {
      to: phone,
      text: input.text,
    });
    return r.externalMessageId;
  };

  const variants = sendTarget.isPhone ? phoneVariants(sanitized) : [sanitized];
  let workingPhone = sanitized;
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

  const content_type = input.kind === 'template' ? 'template' : 'text';
  const content_text =
    input.kind === 'text'
      ? input.text
      : templateContentText(templateRow, input.params ?? []);
  const template_name = input.kind === 'template' ? input.templateName : null;
  const preview =
    input.kind === 'template'
      ? (content_text ?? `[template:${input.templateName}]`)
      : input.text;

  await withTenantTransaction({ accountId: input.accountId }, async (client) => {
    if (sendTarget.isPhone && workingPhone !== sanitized) {
      await client.query(
        `UPDATE public.contacts SET phone = $1 WHERE id = $2 AND account_id = $3`,
        [workingPhone, contact.id, input.accountId]
      );
    }

    try {
      await client.query(
        `INSERT INTO public.messages (
           conversation_id, whatsapp_config_id, sender_type, content_type, content_text,
           media_url, template_name, message_id, status
         ) VALUES ($1, $2, 'bot', $3, $4, $5, $6, $7, 'sent')`,
        [
          input.conversationId,
          whatsappConfigId ?? null,
          content_type,
          content_text,
          templateHeaderMediaUrl(templateRow),
          template_name,
          waMessageId,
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
      [preview, input.conversationId, input.accountId]
    );
  });

  return { whatsapp_message_id: waMessageId };
}
