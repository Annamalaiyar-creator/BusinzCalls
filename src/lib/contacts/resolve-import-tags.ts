import { query } from '@/lib/db/pool';

const DEFAULT_TAG_COLOR = '#3b82f6';

function tagKey(name: string): string {
  return name.trim().toLowerCase();
}

async function findTagIdsByName(
  accountId: string,
  names: string[]
): Promise<Map<string, string>> {
  const keys = Array.from(new Set(names.map(tagKey).filter(Boolean)));
  const tagIdByKey = new Map<string, string>();
  if (keys.length === 0) return tagIdByKey;

  const { rows } = await query<{ id: string; name: string }>(
    `SELECT id, name
     FROM public.tags
     WHERE account_id = $1 AND lower(name) = ANY($2::text[])
     ORDER BY created_at ASC, id ASC`,
    [accountId, keys]
  );

  for (const tag of rows) {
    const key = tagKey(tag.name);
    if (!tagIdByKey.has(key)) {
      tagIdByKey.set(key, tag.id);
    }
  }

  return tagIdByKey;
}

export interface ResolveImportTagsResult {
  tagIdByKey: Map<string, string>;
  skippedNames: string[];
}

export async function resolveImportTagIds(
  params: {
    accountId: string;
    userId: string;
    tagNames: string[];
    canCreateTags: boolean;
    defaultColor?: string;
  }
): Promise<ResolveImportTagsResult> {
  const { accountId, userId, tagNames, canCreateTags } = params;
  const defaultColor = params.defaultColor ?? DEFAULT_TAG_COLOR;

  const uniqueNames: string[] = [];
  const seen = new Set<string>();
  for (const raw of tagNames) {
    const name = raw.trim();
    if (!name) continue;
    const key = tagKey(name);
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueNames.push(name);
  }

  if (uniqueNames.length === 0) {
    return { tagIdByKey: new Map(), skippedNames: [] };
  }

  const tagIdByKey = await findTagIdsByName(accountId, uniqueNames);

  const skippedNames: string[] = [];
  const toCreate: string[] = [];

  for (const name of uniqueNames) {
    const key = tagKey(name);
    if (tagIdByKey.has(key)) continue;
    if (canCreateTags) toCreate.push(name);
    else skippedNames.push(name);
  }

  if (toCreate.length > 0) {
    for (const name of toCreate) {
      await query(
        `INSERT INTO public.tags (user_id, account_id, name, color)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (account_id, lower(name)) DO NOTHING`,
        [userId, accountId, name, defaultColor]
      );
    }

    const refreshed = await findTagIdsByName(accountId, toCreate);
    for (const [k, v] of refreshed.entries()) {
      tagIdByKey.set(k, v);
    }
  }

  return { tagIdByKey, skippedNames };
}

export interface ContactTagAssignment {
  contactId: string;
  tagNames: string[];
}

export async function assignImportedContactTags(
  assignments: ContactTagAssignment[],
  tagIdByKey: Map<string, string>
): Promise<number> {
  const contactIds: string[] = [];
  const tagIds: string[] = [];

  for (const { contactId, tagNames } of assignments) {
    const assignedTagIds = new Set<string>();
    for (const name of tagNames) {
      const tagId = tagIdByKey.get(name.trim().toLowerCase());
      if (!tagId || assignedTagIds.has(tagId)) continue;
      assignedTagIds.add(tagId);
      contactIds.push(contactId);
      tagIds.push(tagId);
    }
  }

  if (contactIds.length === 0) return 0;

  await query(
    `INSERT INTO public.contact_tags (contact_id, tag_id)
     SELECT * FROM unnest($1::uuid[], $2::uuid[])
     ON CONFLICT (contact_id, tag_id) DO NOTHING`,
    [contactIds, tagIds]
  );

  return contactIds.length;
}
