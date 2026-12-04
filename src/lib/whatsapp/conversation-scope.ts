import { query } from '@/lib/db/pool';
import { getT } from '@/lib/i18n/translate';

const t = getT('LibErrors');

/**
 * Throw unless `conversationId` is a conversation of `accountId`.
 */
export async function assertConversationInAccount(
  conversationId: string,
  accountId: string
): Promise<void> {
  let rows: Array<{ id: string }>;
  try {
    const res = await query<{ id: string }>(
      `SELECT id FROM public.conversations WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [conversationId, accountId]
    );
    rows = res.rows;
  } catch (error) {
    throw new Error(
      t('send.conversationLookupFailed', {
        message: error instanceof Error ? error.message : String(error),
      })
    );
  }
  if (rows.length === 0) {
    throw new Error(t('send.conversationNotFound'));
  }
}
