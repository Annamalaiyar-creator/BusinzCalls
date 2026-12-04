import { query } from '@/lib/db/pool';
import { getT } from '@/lib/i18n/translate';
import { isUuid } from '@/lib/api/v1/pagination';

const t = getT('LibErrors');

export class ContactTagWriteError extends Error {
  readonly status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = 'ContactTagWriteError';
    this.status = status;
  }
}

interface ContactTagWriteInput {
  accountId: string;
  contactId: string;
  tagId: string;
}

async function assertContactAndTagOwnership(
  input: ContactTagWriteInput
): Promise<void> {
  if (!isUuid(input.contactId)) {
    throw new ContactTagWriteError(t('tags.invalidContactId'), 400);
  }
  if (!isUuid(input.tagId)) {
    throw new ContactTagWriteError(t('tags.invalidTagId'), 400);
  }

  let contactRows: Array<{ id: string }>;
  let tagRows: Array<{ id: string }>;
  try {
    const [contactResult, tagResult] = await Promise.all([
      query<{ id: string }>(
        `SELECT id FROM public.contacts WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [input.contactId, input.accountId]
      ),
      query<{ id: string }>(
        `SELECT id FROM public.tags WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [input.tagId, input.accountId]
      ),
    ]);
    contactRows = contactResult.rows;
    tagRows = tagResult.rows;
  } catch {
    throw new ContactTagWriteError(t('tags.verifyFailed'));
  }

  if (contactRows.length === 0) {
    throw new ContactTagWriteError(t('tags.contactNotFound'), 404);
  }
  if (tagRows.length === 0) {
    throw new ContactTagWriteError(t('tags.tagNotFound'), 404);
  }
}

export async function addContactTagIfAbsent(
  input: ContactTagWriteInput
): Promise<boolean> {
  await assertContactAndTagOwnership(input);

  try {
    const res = await query<{ id: string }>(
      `INSERT INTO public.contact_tags (contact_id, tag_id)
       VALUES ($1, $2)
       ON CONFLICT (contact_id, tag_id) DO NOTHING
       RETURNING id`,
      [input.contactId, input.tagId]
    );
    return (res.rowCount ?? 0) > 0;
  } catch (error) {
    throw new ContactTagWriteError(
      t('tags.addFailed', {
        message: error instanceof Error ? error.message : String(error),
      })
    );
  }
}

export async function removeContactTag(
  input: ContactTagWriteInput
): Promise<void> {
  await assertContactAndTagOwnership(input);

  try {
    await query(
      `DELETE FROM public.contact_tags WHERE contact_id = $1 AND tag_id = $2`,
      [input.contactId, input.tagId]
    );
  } catch (error) {
    throw new ContactTagWriteError(
      t('tags.removeFailed', {
        message: error instanceof Error ? error.message : String(error),
      })
    );
  }
}
