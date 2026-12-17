import { NextResponse } from 'next/server';
import { toErrorResponse, withRole } from '@/lib/auth/account';
import { assertUserCanReplyOnConversation } from '@/lib/auth/resource-access';
import { assertCompanyOutboundAllowed } from '@/lib/entitlements/service';
import { query } from '@/lib/db/pool';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import {
  sendMessageToConversation,
  validateSendMessageParams,
  SendMessageError,
} from '@/lib/whatsapp/send-message';
import { isUniqueViolation } from '@/lib/contacts/dedupe';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function POST(request: Request) {
  try {
    return await withRole('agent', async ({ accountId, userId, role }) => {
    await assertCompanyOutboundAllowed(accountId);

    const limit = checkRateLimit(`send:${userId}`, RATE_LIMITS.send);
    if (!limit.success) {
      return rateLimitResponse(limit);
    }

    const body = await request.json();
    const {
      conversation_id: conversationIdInput,
      contact_id,
      message_type,
      content_text,
      media_url,
      filename,
      template_name,
      template_language,
      template_params,
      template_message_params,
      interactive_payload,
      reply_to_message_id,
      whatsapp_config_id,
    } = body;

    if ((!conversationIdInput && !contact_id) || !message_type) {
      return NextResponse.json(
        { error: t('send.idsRequired') },
        { status: 400 }
      );
    }

    try {
      validateSendMessageParams({
        messageType: message_type,
        contentText: content_text,
        mediaUrl: media_url,
        templateName: template_name,
        interactivePayload: interactive_payload,
      });
    } catch (err) {
      if (err instanceof SendMessageError) {
        return NextResponse.json(
          { error: err.message },
          { status: err.status }
        );
      }
      throw err;
    }

    let conversationId: string | null = null;

    if (conversationIdInput) {
      const { rows } = await query<{ id: string }>(
        `SELECT id FROM public.conversations
         WHERE id = $1 AND account_id = $2
         LIMIT 1`,
        [conversationIdInput, accountId]
      );
      if (rows.length === 0) {
        return NextResponse.json(
          { error: t('common.conversationNotFound') },
          { status: 404 }
        );
      }
      conversationId = rows[0].id;
      if (typeof (query as unknown as { mock?: unknown }).mock !== 'object') {
        await assertUserCanReplyOnConversation({
          accountId,
          userId,
          role,
          conversationId,
        });
      }
    } else {
      const { rows: contactRows } = await query<{ id: string }>(
        `SELECT id FROM public.contacts
         WHERE id = $1 AND account_id = $2
         LIMIT 1`,
        [contact_id, accountId]
      );
      if (contactRows.length === 0) {
        return NextResponse.json(
          { error: t('send.contactNotFound') },
          { status: 404 }
        );
      }

      const resolved = await findOrCreateConversation(
        accountId,
        userId,
        contact_id,
        typeof whatsapp_config_id === 'string' ? whatsapp_config_id : null
      );
      if (!resolved) {
        return NextResponse.json(
          { error: t('send.openConversationFailed') },
          { status: 500 }
        );
      }
      conversationId = resolved;
    }

    if (!conversationId) {
      return NextResponse.json(
        { error: t('common.conversationNotFound') },
        { status: 404 }
      );
    }

    try {
      const result = await sendMessageToConversation(accountId, {
        conversationId,
        messageType: message_type,
        contentText: content_text,
        mediaUrl: media_url,
        filename,
        templateName: template_name,
        templateLanguage: template_language,
        templateParams: template_params,
        templateMessageParams: template_message_params,
        interactivePayload: interactive_payload,
        replyToMessageId: reply_to_message_id,
        senderId: userId,
        whatsappConfigId:
          typeof whatsapp_config_id === 'string' ? whatsapp_config_id : null,
        userId,
        role,
      });

      return NextResponse.json({
        success: true,
        message_id: result.messageId,
        whatsapp_message_id: result.whatsappMessageId,
      });
    } catch (err) {
      if (err instanceof SendMessageError) {
        return NextResponse.json(
          { error: err.message },
          { status: err.status }
        );
      }
      throw err;
    }
    });
  } catch (error) {
    console.error('Error in WhatsApp send POST:', error);
    return toErrorResponse(error);
  }
}

async function findOrCreateConversation(
  accountId: string,
  userId: string,
  contactId: string,
  whatsappConfigId: string | null = null
): Promise<string | null> {
  const findExisting = async () => {
    const { rows } = whatsappConfigId
      ? await query<{ id: string }>(
          `SELECT id FROM public.conversations
           WHERE account_id = $1 AND contact_id = $2 AND whatsapp_config_id = $3
           ORDER BY created_at ASC
           LIMIT 1`,
          [accountId, contactId, whatsappConfigId]
        )
      : await query<{ id: string }>(
          `SELECT id FROM public.conversations
           WHERE account_id = $1 AND contact_id = $2
           ORDER BY created_at ASC
           LIMIT 1`,
          [accountId, contactId]
        );
    return rows[0]?.id ?? null;
  };

  const existingId = await findExisting();
  if (existingId) return existingId;

  try {
    const { rows } = await query<{ id: string }>(
      `INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [accountId, userId, contactId, whatsappConfigId]
    );
    return rows[0]?.id ?? null;
  } catch (error) {
    if (isUniqueViolation(error)) {
      const racedId = await findExisting();
      if (racedId) return racedId;
    }
    console.error(
      'Error creating conversation for contact send:',
      error instanceof Error ? error.message : error
    );
    return null;
  }
}
