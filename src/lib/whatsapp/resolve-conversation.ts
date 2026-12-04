import { query } from '@/lib/db/pool';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import { resolveAuditUserId, ContactError } from '@/lib/api/v1/contacts';

export interface ResolvedConversation {
  conversationId: string;
  contactId: string;
  contactCreated: boolean;
  conversationCreated: boolean;
}

export async function resolveConversationByPhone(
  accountId: string,
  phone: string,
  name?: string | null
): Promise<ResolvedConversation> {
  const sanitized = parseInternationalPhone(phone);
  if (!sanitized) {
    throw new SendMessageError(
      'bad_request',
      "'to' must be an international phone number with a leading + and country code (e.g. +14155550123)",
      400
    );
  }

  const { rows: configRows } = await query<{ id: string }>(
    `SELECT id FROM public.whatsapp_config WHERE account_id = $1 LIMIT 1`,
    [accountId]
  );
  if (configRows.length === 0) {
    throw new SendMessageError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }

  let ownerUserId: string;
  try {
    ownerUserId = await resolveAuditUserId(accountId);
  } catch (err) {
    if (err instanceof ContactError) {
      throw new SendMessageError('db_error', err.message, err.status);
    }
    throw err;
  }

  let contactId: string;
  let contactCreated = false;

  const existing = await findExistingContact(accountId, sanitized);
  if (existing) {
    contactId = existing.id;
  } else {
    try {
      const { rows } = await query<{ id: string }>(
        `INSERT INTO public.contacts (account_id, user_id, phone, name)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [accountId, ownerUserId, sanitized, name || sanitized]
      );
      contactId = rows[0].id;
      contactCreated = true;
    } catch (createErr) {
      if (isUniqueViolation(createErr)) {
        const raced = await findExistingContact(accountId, sanitized);
        if (raced) {
          contactId = raced.id;
        } else {
          throw new SendMessageError('db_error', 'Failed to create contact', 500);
        }
      } else {
        console.error('[resolve-conversation] contact create error:', createErr);
        throw new SendMessageError('db_error', 'Failed to create contact', 500);
      }
    }
  }

  const conversation = await findOrCreateConversationRow(
    accountId,
    contactId,
    ownerUserId
  );

  return {
    conversationId: conversation.id,
    contactId,
    contactCreated,
    conversationCreated: conversation.created,
  };
}

async function findOrCreateConversationRow(
  accountId: string,
  contactId: string,
  ownerUserId: string
): Promise<{ id: string; created: boolean }> {
  let existing: Array<{ id: string }>;
  try {
    const res = await query<{ id: string }>(
      `SELECT id FROM public.conversations
       WHERE account_id = $1 AND contact_id = $2
       ORDER BY created_at ASC
       LIMIT 1`,
      [accountId, contactId]
    );
    existing = res.rows;
  } catch (findErr) {
    console.error('[resolve-conversation] conversation lookup error:', findErr);
    throw new SendMessageError('db_error', 'Failed to resolve conversation', 500);
  }

  if (existing.length > 0) {
    return { id: existing[0].id, created: false };
  }

  try {
    const { rows } = await query<{ id: string }>(
      `INSERT INTO public.conversations (account_id, user_id, contact_id)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [accountId, ownerUserId, contactId]
    );
    return { id: rows[0].id, created: true };
  } catch (convErr) {
    if (isUniqueViolation(convErr)) {
      const { rows: raced } = await query<{ id: string }>(
        `SELECT id FROM public.conversations
         WHERE account_id = $1 AND contact_id = $2
         ORDER BY created_at ASC
         LIMIT 1`,
        [accountId, contactId]
      );
      if (raced.length > 0) {
        return { id: raced[0].id, created: false };
      }
    }
    console.error('[resolve-conversation] conversation create error:', convErr);
    throw new SendMessageError('db_error', 'Failed to create conversation', 500);
  }
}
