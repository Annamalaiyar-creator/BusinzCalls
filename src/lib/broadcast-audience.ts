import { query } from '@/lib/db/pool';
import type { Contact } from '@/types';

export type CustomFieldOperator = 'is' | 'is_not' | 'contains';

export interface CustomFieldFilter {
  fieldId: string;
  operator: CustomFieldOperator;
  value: string;
}

export type AudienceType = 'all' | 'tags' | 'custom_field' | 'csv';

export interface CsvAudienceRow {
  phone: string;
  name?: string;
}

export interface AudienceConfig {
  type: AudienceType;
  tagIds?: string[];
  customField?: CustomFieldFilter;
  csvContacts?: CsvAudienceRow[];
  excludeTagIds?: string[];
}

export async function fetchTaggedContactIds(
  tagIds: readonly string[]
): Promise<Set<string>> {
  if (tagIds.length === 0) return new Set();
  try {
    const { rows } = await query<{ contact_id: string }>(
      `SELECT DISTINCT contact_id
       FROM public.contact_tags
       WHERE tag_id = ANY($1::uuid[])`,
      [Array.from(tagIds)]
    );
    return new Set(rows.map((r) => r.contact_id));
  } catch (err) {
    throw new Error(
      `Failed to fetch contact tags: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export async function fetchCustomFieldContactIds(
  filter: CustomFieldFilter
): Promise<Set<string>> {
  const { fieldId, operator, value } = filter;
  try {
    let sql = `SELECT DISTINCT contact_id FROM public.contact_custom_values WHERE custom_field_id = $1 AND `;
    let param: string = value;
    if (operator === 'is') {
      sql += `value = $2`;
    } else if (operator === 'is_not') {
      sql += `value IS DISTINCT FROM $2`;
    } else {
      sql += `value ILIKE $2`;
      param = `%${value}%`;
    }
    const { rows } = await query<{ contact_id: string }>(sql, [fieldId, param]);
    return new Set(rows.map((r) => r.contact_id));
  } catch (err) {
    throw new Error(
      `Failed to fetch custom field matches: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export async function fetchContactsByIds(
  accountId: string,
  ids: readonly string[]
): Promise<Contact[]> {
  if (ids.length === 0) return [];
  try {
    const { rows } = await query<Contact>(
      `SELECT * FROM public.contacts
       WHERE account_id = $1 AND id = ANY($2::uuid[])
       ORDER BY id ASC`,
      [accountId, Array.from(ids)]
    );
    return rows;
  } catch (err) {
    throw new Error(
      `Failed to fetch contacts: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export async function fetchAllContacts(accountId: string): Promise<Contact[]> {
  try {
    const { rows } = await query<Contact>(
      `SELECT * FROM public.contacts WHERE account_id = $1 ORDER BY id ASC`,
      [accountId]
    );
    return rows;
  } catch (err) {
    throw new Error(
      `Failed to fetch contacts: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

async function fetchExcludedIds(
  audience: AudienceConfig
): Promise<Set<string>> {
  if (!audience.excludeTagIds || audience.excludeTagIds.length === 0) {
    return new Set();
  }
  return fetchTaggedContactIds(audience.excludeTagIds);
}

function hasCustomFieldFilter(
  audience: AudienceConfig
): audience is AudienceConfig & { customField: CustomFieldFilter } {
  return Boolean(audience.customField?.fieldId);
}

async function fetchAudienceContactIds(
  audience: AudienceConfig
): Promise<Set<string> | null> {
  if (
    audience.type === 'tags' &&
    audience.tagIds &&
    audience.tagIds.length > 0
  ) {
    return fetchTaggedContactIds(audience.tagIds);
  }
  if (audience.type === 'custom_field' && hasCustomFieldFilter(audience)) {
    return fetchCustomFieldContactIds(audience.customField);
  }
  return null;
}

export async function resolveAudienceContacts(
  accountId: string,
  audience: AudienceConfig,
  resolveCsv: (rows: CsvAudienceRow[]) => Promise<Contact[]>
): Promise<Contact[]> {
  const excluded = await fetchExcludedIds(audience);
  const keep = (contact: Contact) => !excluded.has(contact.id);

  if (audience.type === 'all') {
    return (await fetchAllContacts(accountId)).filter(keep);
  }
  if (audience.type === 'csv') {
    if (!audience.csvContacts) return [];
    return (await resolveCsv(audience.csvContacts)).filter(keep);
  }

  const ids = await fetchAudienceContactIds(audience);
  if (!ids) return [];
  const wanted = [...ids].filter((id) => !excluded.has(id));
  if (wanted.length === 0) return [];
  return fetchContactsByIds(accountId, wanted);
}

export async function countAudience(
  accountId: string,
  audience: AudienceConfig
): Promise<number | null> {
  if (audience.type === 'csv') {
    return audience.csvContacts && audience.csvContacts.length > 0
      ? audience.csvContacts.length
      : null;
  }

  if (audience.type === 'all') {
    const { rows } = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.contacts WHERE account_id = $1`,
      [accountId]
    );
    const total = Number(rows[0]?.cnt ?? 0);
    const excluded = await fetchExcludedIds(audience);
    return Math.max(0, total - excluded.size);
  }

  if (audience.type === 'custom_field' && !audience.customField?.value) {
    return null;
  }

  const ids = await fetchAudienceContactIds(audience);
  if (!ids) return null;
  const excluded = await fetchExcludedIds(audience);
  let size = 0;
  for (const id of ids) if (!excluded.has(id)) size++;
  return size;
}
