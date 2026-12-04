import { query } from '@/lib/db/pool';
import {
  canAdvanceMessageStatus,
  furthestReachableStatus,
  isMessageStatus,
  statusesAdvanceableTo,
} from './message-status';

export interface MessageStatusFailure {
  code: number;
  title: string;
  details: string | null;
}

export interface IncomingMessageStatus {
  wamid: string;
  status: string;
  failure: MessageStatusFailure | null;
  statusAt: string | null;
}

export interface AdvancedMessage {
  id: string;
  conversation_id: string;
}

interface AccountMessage extends AdvancedMessage {
  status: string;
}

interface PendingStatusRow {
  status: string;
  error_code: number | null;
  error_title: string | null;
  error_details: string | null;
}

export const PENDING_STATUS_TTL_MS = 24 * 60 * 60 * 1000;

async function findAccountMessages(
  accountId: string,
  wamid: string
): Promise<AccountMessage[] | null> {
  try {
    const res = await query<AccountMessage>(
      `SELECT m.id, m.conversation_id, m.status
       FROM public.messages m
       INNER JOIN public.conversations c ON c.id = m.conversation_id
       WHERE m.message_id = $1 AND c.account_id = $2`,
      [wamid, accountId]
    );
    return res.rows;
  } catch (error) {
    console.error(
      '[message-status] message lookup failed:',
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

async function advanceMessages(
  rows: AccountMessage[],
  status: string,
  failure: MessageStatusFailure | null
): Promise<AdvancedMessage[]> {
  const ids = rows
    .filter((row) => canAdvanceMessageStatus(row.status, status))
    .map((row) => row.id);
  if (ids.length === 0) return [];

  const allowedPrior = statusesAdvanceableTo(status);
  try {
    const res =
      status === 'failed' && failure
        ? await query<AdvancedMessage>(
            `UPDATE public.messages
             SET status = $1,
                 error_code = $2,
                 error_title = $3,
                 error_details = $4
             WHERE id = ANY($5::uuid[])
               AND status = ANY($6::text[])
             RETURNING id, conversation_id`,
            [status, failure.code, failure.title, failure.details, ids, allowedPrior]
          )
        : await query<AdvancedMessage>(
            `UPDATE public.messages
             SET status = $1
             WHERE id = ANY($2::uuid[])
               AND status = ANY($3::text[])
             RETURNING id, conversation_id`,
            [status, ids, allowedPrior]
          );
    return res.rows;
  } catch (error) {
    console.error(
      '[message-status] status update failed:',
      error instanceof Error ? error.message : error
    );
    return [];
  }
}

async function storePendingStatus(
  accountId: string,
  incoming: IncomingMessageStatus
): Promise<void> {
  try {
    await query(
      `INSERT INTO public.pending_message_statuses (
         account_id, wamid, status, error_code, error_title, error_details, status_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (account_id, wamid, status) DO NOTHING`,
      [
        accountId,
        incoming.wamid,
        incoming.status,
        incoming.failure?.code ?? null,
        incoming.failure?.title ?? null,
        incoming.failure?.details ?? null,
        incoming.statusAt,
      ]
    );
  } catch (error) {
    console.error(
      '[message-status] parking early status failed:',
      error instanceof Error ? error.message : error
    );
    return;
  }

  try {
    await query(
      `DELETE FROM public.pending_message_statuses WHERE created_at < $1`,
      [new Date(Date.now() - PENDING_STATUS_TTL_MS).toISOString()]
    );
  } catch (error) {
    console.error(
      '[message-status] pruning stale early statuses failed:',
      error instanceof Error ? error.message : error
    );
  }
}

export async function applyPendingMessageStatuses(
  accountId: string,
  wamid: string
): Promise<AdvancedMessage[]> {
  if (!wamid) return [];

  let parked: PendingStatusRow[];
  try {
    const res = await query<PendingStatusRow>(
      `SELECT status, error_code, error_title, error_details
       FROM public.pending_message_statuses
       WHERE account_id = $1 AND wamid = $2`,
      [accountId, wamid]
    );
    parked = res.rows;
  } catch (error) {
    console.error(
      '[message-status] early status lookup failed:',
      error instanceof Error ? error.message : error
    );
    return [];
  }

  if (parked.length === 0) return [];

  const rows = await findAccountMessages(accountId, wamid);
  if (!rows || rows.length === 0) return [];

  const advanced: AdvancedMessage[] = [];
  for (const row of rows) {
    const target = furthestReachableStatus(
      row.status,
      parked.map((p) => p.status)
    );
    if (!target) continue;
    const failed = parked.find((p) => p.status === 'failed');
    const failure =
      target === 'failed' && failed && failed.error_code !== null
        ? {
            code: failed.error_code,
            title: failed.error_title ?? '',
            details: failed.error_details,
          }
        : null;
    advanced.push(...(await advanceMessages([row], target, failure)));
  }

  try {
    await query(
      `DELETE FROM public.pending_message_statuses
       WHERE account_id = $1 AND wamid = $2`,
      [accountId, wamid]
    );
  } catch (error) {
    console.error(
      '[message-status] clearing applied early statuses failed:',
      error instanceof Error ? error.message : error
    );
  }

  return advanced;
}

export async function applyMessageStatus(
  accountId: string,
  incoming: IncomingMessageStatus
): Promise<AdvancedMessage[]> {
  if (!isMessageStatus(incoming.status)) return [];
  const rows = await findAccountMessages(accountId, incoming.wamid);
  if (!rows) return [];
  if (rows.length > 0) {
    return advanceMessages(rows, incoming.status, incoming.failure);
  }

  await storePendingStatus(accountId, incoming);
  return applyPendingMessageStatuses(accountId, incoming.wamid);
}
