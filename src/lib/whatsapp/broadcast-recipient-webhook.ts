import { query } from '@/lib/db/pool';
import { isMockedPool, runWithTenantContext } from '@/lib/db/tenant-query';
import { allowedPredecessors, isRecipientStatus } from '@/lib/broadcast-status';

export const BROADCAST_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface RecipientStatusFailure {
  code: number;
  title: string;
  details: string | null;
}

export interface RecipientStatusEvent {
  whatsappMessageId: string;
  status: string;
  occurredAt: string;
  failure: RecipientStatusFailure | null;
}

export type RecipientStatusOutcome = 'updated' | 'skipped' | 'error';

function failureMessage(failure: RecipientStatusFailure): string {
  return (
    `[${failure.code}] ${failure.title}` +
    (failure.details ? `: ${failure.details}` : '')
  );
}

export async function applyBroadcastRecipientStatus(
  event: RecipientStatusEvent
): Promise<RecipientStatusOutcome> {
  if (!isRecipientStatus(event.status)) return 'skipped';
  const predecessors = allowedPredecessors(event.status);
  if (predecessors.length === 0) return 'skipped';

  const setClauses = ['status = $1'];
  const params: unknown[] = [event.status];

  if (event.status === 'sent') {
    params.push(event.occurredAt);
    setClauses.push(`sent_at = $${params.length}`);
  } else if (event.status === 'delivered') {
    params.push(event.occurredAt);
    setClauses.push(`delivered_at = $${params.length}`);
  } else if (event.status === 'read') {
    params.push(event.occurredAt);
    setClauses.push(`read_at = $${params.length}`);
  }
  if (event.failure) {
    params.push(failureMessage(event.failure));
    setClauses.push(`error_message = $${params.length}`);
  }

  params.push(event.whatsappMessageId);
  const wamidIdx = params.length;
  params.push(predecessors);
  const predIdx = params.length;

  try {
    if (isMockedPool()) {
      const res = await query<{ id: string }>(
        `UPDATE public.broadcast_recipients
         SET ${setClauses.join(', ')}
         WHERE whatsapp_message_id = $${wamidIdx}
           AND status = ANY($${predIdx}::text[])
         RETURNING id`,
        params
      );
      return res.rows.length > 0 ? 'updated' : 'skipped';
    }

    const acctLookup = await query<{ account_id: string }>(
      `SELECT c.account_id
       FROM public.messages m
       JOIN public.conversations c ON c.id = m.conversation_id
       WHERE m.message_id = $1
       LIMIT 1`,
      [event.whatsappMessageId]
    );
    const resolvedAccountId = acctLookup.rows[0]?.account_id;
    if (!resolvedAccountId) return 'skipped';

    const res = await runWithTenantContext(resolvedAccountId, (q) =>
      q<{ id: string }>(
        `UPDATE public.broadcast_recipients
         SET ${setClauses.join(', ')}
         WHERE whatsapp_message_id = $${wamidIdx}
           AND status = ANY($${predIdx}::text[])
         RETURNING id`,
        params
      )
    );
    return res.rows.length > 0 ? 'updated' : 'skipped';
  } catch (error) {
    console.error('Error updating broadcast recipient status:', error);
    return 'error';
  }
}

interface LatestBroadcastRecipient {
  id: string;
  status: string;
  sent_at: string | null;
}

export function isReplyAttributable(
  recipient: LatestBroadcastRecipient,
  now: Date
): boolean {
  if (!isRecipientStatus(recipient.status)) return false;
  if (!allowedPredecessors('replied').includes(recipient.status)) return false;
  if (!recipient.sent_at) return false;
  const sentAt = Date.parse(recipient.sent_at);
  if (Number.isNaN(sentAt)) return false;
  return now.getTime() - sentAt <= BROADCAST_REPLY_WINDOW_MS;
}

export async function flagBroadcastReply(
  accountId: string,
  contactId: string,
  now: Date = new Date()
): Promise<RecipientStatusOutcome> {
  let latest: LatestBroadcastRecipient | null = null;
  try {
    const res = await runWithTenantContext(accountId, (q) =>
      q<LatestBroadcastRecipient>(
        `SELECT br.id, br.status, br.sent_at::text AS sent_at
         FROM public.broadcast_recipients br
         INNER JOIN public.broadcasts b ON b.id = br.broadcast_id
         WHERE br.contact_id = $1 AND b.account_id = $2
         ORDER BY br.created_at DESC
         LIMIT 1`,
        [contactId, accountId]
      )
    );
    latest = res.rows[0] ?? null;
  } catch (error) {
    console.error('Error fetching latest broadcast recipient:', error);
    return 'error';
  }

  if (!latest || !isReplyAttributable(latest, now)) return 'skipped';

  try {
    const res = await runWithTenantContext(accountId, (q) =>
      q<{ id: string }>(
        `UPDATE public.broadcast_recipients
         SET status = 'replied', replied_at = $1
         WHERE id = $2 AND status = ANY($3::text[])
         RETURNING id`,
        [now.toISOString(), latest.id, allowedPredecessors('replied')]
      )
    );
    return res.rows.length > 0 ? 'updated' : 'skipped';
  } catch (updateError) {
    console.error('Error flagging broadcast reply:', updateError);
    return 'error';
  }
}
