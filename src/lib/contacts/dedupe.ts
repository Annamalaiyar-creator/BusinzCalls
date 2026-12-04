import { query } from '@/lib/db/pool';
import { normalizePhone, phoneVariants } from '@/lib/whatsapp/phone-utils';
import {
  dedupeByPhone,
  isExactMatch,
  isUniqueViolation,
  normalizeKey,
  pickBestPhoneMatch,
  type ExistingContact,
} from './dedupe-utils';

export {
  dedupeByPhone,
  isExactMatch,
  isUniqueViolation,
  normalizeKey,
  pickBestPhoneMatch,
  type ExistingContact,
};

/**
 * Find an existing contact in `accountId` whose phone matches `phone`,
 * or null.
 */
export async function findExistingContact(
  accountId: string,
  phone: string
): Promise<ExistingContact | null> {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;

  try {
    const { rows } = await query<ExistingContact>(
      `SELECT * FROM public.contacts
       WHERE account_id = $1 AND phone_normalized = ANY($2::text[])`,
      [accountId, phoneVariants(normalized)]
    );
    return pickBestPhoneMatch(rows, phone);
  } catch {
    return null;
  }
}


