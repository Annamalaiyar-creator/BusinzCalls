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
  whatsappConfigId: string | null;
}

export async function resolveConversationByPhone(
  accountId: string,
  phone: string,
  name?: string | null,
  opts?: { whatsappConfigId?: string | null; fromPhone?: string | null }
): Promise<ResolvedConversation> {
  const sanitized = parseInternationalPhone(phone);
  if (!sanitized) {
    throw new SendMessageError(
      'bad_request',
      "'to' must be an international phone number with a leading + and country code (e.g. +14155550123)",
      400
    );
  }

  let resolvedWhatsappConfigId: string | null = null;
  if (opts?.whatsappConfigId) {
    const { rows: cfg } = await query<{ id: string }>(
      `SELECT id FROM public.whatsapp_config WHERE account_id = $1 AND id = $2 LIMIT 1`,
      [accountId, opts.whatsappConfigId]
    );
    if (cfg.length === 0) {
      throw new SendMessageError(
        'whatsapp_config_not_found',
        'Specified whatsapp_config_id was not found for this account.',
        404
      );
    }
    resolvedWhatsappConfigId = cfg[0].id;
  } else if (opts?.fromPhone) {
    const digits = opts.fromPhone.replace(/\D/g, '');
    if (!digits) {
      throw new SendMessageError(
        'bad_request',
        "'from' must be a valid WhatsApp phone number.",
        400
      );
    }
    const { rows: cfg } = await query<{ id: string }>(
      `SELECT id FROM public.whatsapp_config
       WHERE account_id = $1
         AND regexp_replace(COALESCE(display_phone_number, ''), '\\D', '', 'g') = $2
       LIMIT 1`,
      [accountId, digits]
    );
    if (cfg.length === 0) {
      throw new SendMessageError(
        'whatsapp_config_not_found',
        'No connected WhatsApp number matched the specified from number.',
        404
      );
    }
    resolvedWhatsappConfigId = cfg[0].id;
  } else {
    const { rows: configRows } = await query<{ id: string }>(
      `SELECT id FROM public.whatsapp_config WHERE account_id = $1 ORDER BY is_default DESC, created_at ASC LIMIT 1`,
      [accountId]
    );
    if (configRows.length === 0) {
      throw new SendMessageError(
        'whatsapp_not_configured',
        'WhatsApp not configured. Please set up your WhatsApp integration first.',
        400
      );
    }
    resolvedWhatsappConfigId = configRows[0].id;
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
    ownerUserId,
    opts?.whatsappConfigId || opts?.fromPhone ? resolvedWhatsappConfigId : null
  );

  return {
    conversationId: conversation.id,
    contactId,
    contactCreated,
    conversationCreated: conversation.created,
    whatsappConfigId: opts?.whatsappConfigId || opts?.fromPhone ? resolvedWhatsappConfigId : null,
  };
}

async function findOrCreateConversationRow(
  accountId: string,
  contactId: string,
  ownerUserId: string,
  whatsappConfigId: string | null
): Promise<{ id: string; created: boolean }> {
  let existing: Array<{ id: string }>;
  try {
    const res = whatsappConfigId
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
    existing = res.rows;
  } catch (findErr) {
    console.error('[resolve-conversation] conversation lookup error:', findErr);
    throw new SendMessageError('db_error', 'Failed to resolve conversation', 500);
  }

  if (existing.length > 0) {
    return { id: existing[0].id, created: false };
  }

  try {
    const { rows } = whatsappConfigId
      ? await query<{ id: string }>(
          `INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [accountId, ownerUserId, contactId, whatsappConfigId]
        )
      : await query<{ id: string }>(
          `INSERT INTO public.conversations (account_id, user_id, contact_id)
           VALUES ($1, $2, $3)
           RETURNING id`,
          [accountId, ownerUserId, contactId]
        );
    return { id: rows[0].id, created: true };
  } catch (convErr) {
    if (isUniqueViolation(convErr)) {
      const { rows: raced } = whatsappConfigId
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
      if (raced.length > 0) {
        return { id: raced[0].id, created: false };
      }
    }
    console.error('[resolve-conversation] conversation create error:', convErr);
    throw new SendMessageError('db_error', 'Failed to create conversation', 500);
  }
}
