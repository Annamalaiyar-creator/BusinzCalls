import { query } from '@/lib/db/pool';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { resolveImportTagIds } from '@/lib/contacts/resolve-import-tags';
import { addContactTagAndDispatch } from '@/lib/contacts/tag-events';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';

export interface ApiContact {
  id: string;
  phone: string;
  name: string | null;
  email: string | null;
  company: string | null;
  avatar_url: string | null;
  tags: { id: string; name: string; color: string }[];
  created_at: string;
  updated_at: string;
}

export class ContactError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ContactError';
    this.status = status;
  }
}

type RawTagJoin = { tags: { id: string; name: string; color: string } | null };

export function serializeContact(row: Record<string, unknown>): ApiContact {
  let tags: { id: string; name: string; color: string }[] = [];
  if (Array.isArray(row.tags)) {
    tags = (row.tags as Array<{ id: string; name: string; color: string }>).filter(
      (t) => t != null && typeof t.id === 'string'
    );
  } else if (Array.isArray(row.contact_tags)) {
    const joins = row.contact_tags as RawTagJoin[];
    tags = joins
      .map((j) => j.tags)
      .filter((t): t is NonNullable<RawTagJoin['tags']> => t != null)
      .map((t) => ({ id: t.id, name: t.name, color: t.color }));
  }

  return {
    id: row.id as string,
    phone: row.phone as string,
    name: (row.name as string | null) ?? null,
    email: (row.email as string | null) ?? null,
    company: (row.company as string | null) ?? null,
    avatar_url: (row.avatar_url as string | null) ?? null,
    tags,
    created_at:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : (row.created_at as string),
    updated_at:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : (row.updated_at as string),
  };
}

export async function resolveAuditUserId(accountId: string): Promise<string> {
  const { rows: configRows } = await query<{ user_id: string | null }>(
    `SELECT user_id FROM public.whatsapp_config
     WHERE account_id = $1 AND user_id IS NOT NULL
     ORDER BY created_at ASC
     LIMIT 1`,
    [accountId]
  );
  if (configRows[0]?.user_id) return configRows[0].user_id;

  const { rows: accountRows } = await query<{ owner_user_id: string | null }>(
    `SELECT owner_user_id FROM public.accounts WHERE id = $1 LIMIT 1`,
    [accountId]
  );
  if (accountRows[0]?.owner_user_id) return accountRows[0].owner_user_id;

  const { rows: profileRows } = await query<{ user_id: string }>(
    `SELECT user_id FROM public.profiles
     WHERE account_id = $1 AND account_role = 'owner'
     ORDER BY created_at ASC
     LIMIT 1`,
    [accountId]
  );
  if (profileRows[0]?.user_id) return profileRows[0].user_id;

  throw new ContactError('Account owner could not be resolved', 500);
}

export interface ContactInput {
  phone: string;
  name?: string | null;
  email?: string | null;
  company?: string | null;
}

export async function findOrCreateContact(
  accountId: string,
  auditUserId: string,
  input: ContactInput
): Promise<{ id: string; created: boolean }> {
  const sanitized = parseInternationalPhone(input.phone);
  if (!sanitized) {
    throw new ContactError(
      "'phone' must be an international phone number with a leading + and country code (e.g. +14155550123)",
      400
    );
  }

  const existing = await findExistingContact(accountId, sanitized);
  if (existing) return { id: existing.id, created: false };

  try {
    const { rows } = await query<{ id: string }>(
      `INSERT INTO public.contacts (account_id, user_id, phone, name, email, company)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        accountId,
        auditUserId,
        sanitized,
        input.name ?? sanitized,
        input.email ?? null,
        input.company ?? null,
      ]
    );
    return { id: rows[0].id, created: true };
  } catch (error) {
    if (isUniqueViolation(error)) {
      const raced = await findExistingContact(accountId, sanitized);
      if (raced) return { id: raced.id, created: false };
    }
    console.error('[api/v1/contacts] create error:', error);
    throw new ContactError('Failed to create contact', 500);
  }
}

export async function setContactTags(
  accountId: string,
  auditUserId: string,
  contactId: string,
  tagNames: string[]
): Promise<void> {
  await syncContactTags(accountId, auditUserId, contactId, tagNames, true);
}

export async function addContactTags(
  accountId: string,
  auditUserId: string,
  contactId: string,
  tagNames: string[]
): Promise<void> {
  await syncContactTags(accountId, auditUserId, contactId, tagNames, false);
}

async function syncContactTags(
  accountId: string,
  auditUserId: string,
  contactId: string,
  tagNames: string[],
  removeUnrequested: boolean
): Promise<void> {
  const { tagIdByKey } = await resolveImportTagIds({
    accountId,
    userId: auditUserId,
    tagNames,
    canCreateTags: true,
  });

  const desired = new Set<string>();
  for (const raw of tagNames) {
    const key = raw.trim().toLowerCase();
    if (!key) continue;
    const tagId = tagIdByKey.get(key);
    if (tagId) desired.add(tagId);
  }

  let existingRows: Array<{ tag_id: string }>;
  try {
    const res = await query<{ tag_id: string }>(
      `SELECT tag_id FROM public.contact_tags WHERE contact_id = $1`,
      [contactId]
    );
    existingRows = res.rows;
  } catch {
    throw new ContactError('Failed to read contact tags', 500);
  }
  const existing = new Set(existingRows.map((r) => r.tag_id));

  const toAdd = [...desired].filter((id) => !existing.has(id));
  const toRemove = removeUnrequested
    ? [...existing].filter((id) => !desired.has(id))
    : [];

  if (toRemove.length > 0) {
    try {
      await query(
        `DELETE FROM public.contact_tags
         WHERE contact_id = $1 AND tag_id = ANY($2::uuid[])`,
        [contactId, toRemove]
      );
    } catch {
      throw new ContactError('Failed to update contact tags', 500);
    }
  }
  if (toAdd.length > 0) {
    for (const tagId of toAdd) {
      try {
        await addContactTagAndDispatch({
          accountId,
          contactId,
          tagId,
        });
      } catch (error) {
        console.error('[api/v1/contacts] tag add failed:', error);
        throw new ContactError('Failed to update contact tags', 500);
      }
    }
  }
}

export async function getContactById(
  accountId: string,
  contactId: string
): Promise<ApiContact | null> {
  const { rows } = await query<Record<string, unknown>>(
    `SELECT c.*,
            COALESCE(
              json_agg(json_build_object('id', t.id, 'name', t.name, 'color', t.color))
              FILTER (WHERE t.id IS NOT NULL),
              '[]'::json
            ) AS tags
     FROM public.contacts c
     LEFT JOIN public.contact_tags ct ON ct.contact_id = c.id
     LEFT JOIN public.tags t ON t.id = ct.tag_id
     WHERE c.id = $1 AND c.account_id = $2
     GROUP BY c.id
     LIMIT 1`,
    [contactId, accountId]
  );
  if (rows.length === 0) return null;
  return serializeContact(rows[0]);
}

export { contactSearchFilter } from '@/lib/contacts/search-filter';
