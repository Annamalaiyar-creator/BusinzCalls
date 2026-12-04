import { randomUUID } from 'node:crypto';
import { query } from '@/lib/db/pool';

export const DELIVERY_LOCK_STALE_MS = 30 * 60 * 1000;
export const LEASE_TTL_MS = 5 * 60 * 1000;
export const LEASE_RPC_ATTEMPTS = 3;
export const LEASE_RPC_BACKOFF_MS = 1000;

export type DeliveryLeaseResult =
  | { status: 'held'; lease: string }
  | { status: 'lost' }
  | { status: 'error'; message: string };

type Sleep = (ms: number) => Promise<unknown>;

const defaultSleep: Sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function acquireWizardDeliveryLease(
  broadcastId: string,
  sleep: Sleep = defaultSleep
): Promise<DeliveryLeaseResult> {
  const lease = randomUUID();
  let lastError = '';
  for (let attempt = 1; attempt <= LEASE_RPC_ATTEMPTS; attempt++) {
    try {
      const now = new Date();
      const leaseUntil = new Date(now.getTime() + LEASE_TTL_MS).toISOString();
      const staleCutoff = new Date(
        now.getTime() - DELIVERY_LOCK_STALE_MS
      ).toISOString();
      const res = await query<{ id: string }>(
        `UPDATE public.broadcasts
         SET delivery_lease_until = $2,
             delivery_locked_at = NULL
         WHERE id = $1
           AND (delivery_lease_until IS NULL OR delivery_lease_until < $3)
           AND (delivery_locked_at IS NULL OR delivery_locked_at < $4)
         RETURNING id`,
        [broadcastId, leaseUntil, now.toISOString(), staleCutoff]
      );
      return res.rows.length > 0 ? { status: 'held', lease } : { status: 'lost' };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (attempt < LEASE_RPC_ATTEMPTS) {
      await sleep(LEASE_RPC_BACKOFF_MS * 2 ** (attempt - 1));
    }
  }
  return { status: 'error', message: lastError };
}

export async function renewWizardDeliveryLease(
  broadcastId: string,
  heldLease: string,
  sleep: Sleep = defaultSleep
): Promise<DeliveryLeaseResult> {
  let lastError = '';
  for (let attempt = 1; attempt <= LEASE_RPC_ATTEMPTS; attempt++) {
    try {
      const leaseUntil = new Date(Date.now() + LEASE_TTL_MS).toISOString();
      const res = await query<{ id: string }>(
        `UPDATE public.broadcasts
         SET delivery_lease_until = $2
         WHERE id = $1
           AND delivery_lease_until IS NOT NULL
           AND delivery_lease_until >= now()
         RETURNING id`,
        [broadcastId, leaseUntil]
      );
      return res.rows.length > 0
        ? { status: 'held', lease: heldLease }
        : { status: 'lost' };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (attempt < LEASE_RPC_ATTEMPTS) {
      await sleep(LEASE_RPC_BACKOFF_MS * 2 ** (attempt - 1));
    }
  }
  return { status: 'error', message: lastError };
}

export async function isBroadcastDeliveryInFlight(
  broadcastId: string
): Promise<boolean> {
  try {
    const staleCutoff = new Date(
      Date.now() - DELIVERY_LOCK_STALE_MS
    ).toISOString();
    const res = await query<{ id: string }>(
      `SELECT id FROM public.broadcasts
       WHERE id = $1
         AND (
           (delivery_lease_until IS NOT NULL AND delivery_lease_until >= now())
           OR (delivery_locked_at IS NOT NULL AND delivery_locked_at >= $2)
         )
       LIMIT 1`,
      [broadcastId, staleCutoff]
    );
    return res.rows.length > 0;
  } catch {
    return false;
  }
}
