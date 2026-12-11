import crypto from 'node:crypto';
import { query, withServiceTransaction } from '@/lib/db/pool';
import { isMockedPool, runServiceQuery, runWithTenantContext } from '@/lib/db/tenant-query';
import { AiError, type AiUsage } from './types';

export interface ManagedAiRequestParams<T> {
  accountId?: string;
  provider: string;
  orgQuotaKey?: string;
  idempotencyKey?: string;
  estimatedTokens?: number;
  maxOrgRpm?: number;
  maxOrgTpm?: number;
  maxWorkspaceRpm?: number;
  maxRetries?: number;
  enforceQuota?: boolean;
  waitOnQuota?: boolean;
  maxQuotaWaitMs?: number;
  now?: () => number;
  fn: () => Promise<T & { usage?: AiUsage | null }>;
}

export interface PendingQuotaRecoveryRecord {
  accountId: string;
  orgQuotaKey: string;
  idempotencyKey: string;
  windowMinute: string;
  orgReservationId: string;
  wsReservationId?: string;
  estimatedTokens: number;
  actualTokens: number;
  usageSource: 'actual' | 'estimated_missing_usage';
  failedAt: string;
  lastError: string;
}

export class AiAccountingPendingError extends AiError {
  readonly recovery: PendingQuotaRecoveryRecord;
  constructor(message: string, recovery: PendingQuotaRecoveryRecord, cause?: unknown) {
    super(message, { code: 'accounting_pending', status: 500 });
    this.name = 'AiAccountingPendingError';
    this.recovery = recovery;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

const DEFAULT_ORG_RPM = 30;
const DEFAULT_ORG_TPM = 8000;
const DEFAULT_WORKSPACE_RPM = 20;

export function deriveOrgQuotaKey(
  provider: string,
  baseUrl?: string | null,
  apiKey?: string,
  explicitQuotaGroup?: string | null
): string {
  if (explicitQuotaGroup && explicitQuotaGroup.trim()) {
    return `${provider}:group:${explicitQuotaGroup.trim()}`;
  }
  const host = baseUrl ? (() => { try { return new URL(baseUrl).host; } catch { return provider; } })() : provider;
  const keyTag = apiKey ? crypto.createHash('sha256').update(apiKey.slice(0, 12)).digest('hex').slice(0, 8) : 'default';
  return `${provider}:${host}:${keyTag}`;
}

export async function cancelAiQueueForConversation(accountId: string, idempotencyPrefix: string): Promise<number> {
  try {
    const res = await runWithTenantContext(accountId, (q) =>
      q(
        `UPDATE public.ai_request_queue
         SET status = 'cancelled', updated_at = NOW()
         WHERE account_id = $1 AND status IN ('queued','claimed') AND idempotency_key LIKE $2`,
        [accountId, `${idempotencyPrefix}%`]
      )
    );
    return res.rowCount ?? 0;
  } catch {
    return 0;
  }
}

export async function processAiQueueBatch(
  workerId: string,
  executor: (job: { id: string; account_id: string }) => Promise<{ ok: boolean; actualTokens?: number; errorCode?: string }>,
  limit = 10
): Promise<number> {
  let processed = 0;
  for (let i = 0; i < limit; i++) {
    const job = await claimNextQueuedAiJob(workerId);
    if (!job) break;
    try {
      const outcome = await executor(job);
      await runWithTenantContext(job.account_id, (q) =>
        q(
          `UPDATE public.ai_request_queue
           SET status = $2, actual_tokens = $3, error_code = $4, completed_at = NOW(), updated_at = NOW()
           WHERE id = $1`,
          [job.id, outcome.ok ? 'completed' : 'failed', outcome.actualTokens ?? null, outcome.errorCode ?? null]
        )
      );
    } catch (err) {
      await runWithTenantContext(job.account_id, (q) =>
        q(
          `UPDATE public.ai_request_queue
           SET status = 'failed', error_code = $2, updated_at = NOW()
           WHERE id = $1`,
          [job.id, err instanceof Error ? err.message.slice(0, 80) : 'worker_error']
        )
      );
    }
    processed++;
  }
  return processed;
}

export async function reclaimExpiredAiQueueLeases(): Promise<number> {
  try {
    if (!isMockedPool()) {
      const res = await runServiceQuery<{ cnt: number }>(
        'worker',
        `SELECT public.reclaim_expired_ai_queue_leases() AS cnt`
      );
      return Number(res.rows[0]?.cnt ?? 0);
    }
    const res = await query(
      `UPDATE public.ai_request_queue
       SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
           worker_id = NULL,
           lease_expires_at = NULL,
           updated_at = NOW()
       WHERE status = 'claimed' AND lease_expires_at < NOW()`
    );
    await query(
      `UPDATE public.ai_request_queue
       SET status = 'expired', updated_at = NOW()
       WHERE status = 'queued' AND expires_at < NOW()`
    );
    return res.rowCount ?? 0;
  } catch {
    return 0;
  }
}

class QuotaDeniedError extends Error {
  constructor(
    public readonly reason: string,
    public readonly retryAfterMs: number
  ) {
    super(reason);
  }
}

export async function releasePersistentQuota(reservationId?: string | null): Promise<boolean> {
  if (!reservationId || isMockedPool()) return false;
  const res = await runServiceQuery<{ released: boolean }>(
    'worker',
    `SELECT public.release_ai_provider_quota($1::uuid) AS released`,
    [reservationId]
  );
  return Boolean(res.rows[0]?.released);
}

export async function releasePersistentQuotaPair(
  orgReservationId?: string | null,
  wsReservationId?: string | null
): Promise<void> {
  if ((!orgReservationId && !wsReservationId) || isMockedPool()) return;
  await withServiceTransaction('worker', async (client) => {
    if (orgReservationId) {
      await client.query(`SELECT public.release_ai_provider_quota($1::uuid)`, [
        orgReservationId,
      ]);
    }
    if (wsReservationId) {
      await client.query(`SELECT public.release_ai_provider_quota($1::uuid)`, [
        wsReservationId,
      ]);
    }
  });
}

export async function tryReservePersistentQuota(params: {
  accountId: string;
  orgQuotaKey: string;
  estimatedTokens: number;
  maxOrgRpm: number;
  maxOrgTpm: number;
  maxWorkspaceRpm: number;
  idempotencyKey?: string;
  now?: () => number;
}): Promise<{
  allowed: boolean;
  alreadyReserved?: boolean;
  retryAfterMs?: number;
  reason?: string;
  reservationId?: string;
  wsReservationId?: string;
  windowMinute?: string;
}> {
  const currentMs = params.now ? params.now() : Date.now();
  const now = new Date(currentMs);
  const windowMinute = new Date(Math.floor(currentMs / 60_000) * 60_000).toISOString();
  const wsKey = `ws:${params.accountId}`;

  if (!isMockedPool()) {
    const orgIdemKey = params.idempotencyKey ? `${params.idempotencyKey}:org` : null;
    const wsIdemKey = params.idempotencyKey ? `${params.idempotencyKey}:ws` : null;
    const msLeft = Math.max(200, 60_000 - (now.getTime() % 60_000));

    try {
      return await withServiceTransaction('worker', async (client) => {
        const orgRes = await client.query<{
          reservation_id: string;
          request_count: number;
          reserved_tokens: number;
          window_minute: string;
          already_reserved: boolean;
        }>(
          `SELECT reservation_id, request_count, reserved_tokens, window_minute::text, already_reserved
           FROM public.reserve_ai_provider_quota_v2($1, $2::timestamptz, $3, $4::uuid, $5)`,
          [params.orgQuotaKey, windowMinute, params.estimatedTokens, params.accountId, orgIdemKey]
        );
        const orgRow = orgRes.rows[0];
        if (
          orgRow &&
          !orgRow.already_reserved &&
          (orgRow.request_count > params.maxOrgRpm || orgRow.reserved_tokens > params.maxOrgTpm)
        ) {
          throw new QuotaDeniedError('org_quota_exceeded', msLeft);
        }

        const wsRes = await client.query<{
          reservation_id: string;
          request_count: number;
          already_reserved: boolean;
        }>(
          `SELECT reservation_id, request_count, already_reserved
           FROM public.reserve_ai_provider_quota_v2($1, $2::timestamptz, $3, $4::uuid, $5)`,
          [wsKey, windowMinute, params.estimatedTokens, params.accountId, wsIdemKey]
        );
        const wsRow = wsRes.rows[0];
        if (wsRow && !wsRow.already_reserved && wsRow.request_count > params.maxWorkspaceRpm) {
          throw new QuotaDeniedError('workspace_fair_share_exceeded', msLeft);
        }

        if (
          params.idempotencyKey &&
          orgRow?.reservation_id &&
          wsRow?.reservation_id &&
          !orgRow.already_reserved &&
          !wsRow.already_reserved
        ) {
          await client.query(
            `INSERT INTO public.ai_accounting_outbox (
               idempotency_key, account_id, org_quota_key,
               org_reservation_id, ws_reservation_id, window_minute,
               estimated_tokens, usage_source, provider_outcome, accounting_status
             )
             VALUES ($1, $2::uuid, $3, $4::uuid, $5::uuid, $6::timestamptz, $7, 'pending', 'reserved', 'reserved')
             ON CONFLICT (idempotency_key) DO NOTHING`,
            [
              params.idempotencyKey,
              params.accountId,
              params.orgQuotaKey,
              orgRow.reservation_id,
              wsRow.reservation_id,
              orgRow.window_minute ?? windowMinute,
              params.estimatedTokens,
            ]
          );
        }

        return {
          allowed: true,
          alreadyReserved: Boolean(orgRow?.already_reserved || wsRow?.already_reserved),
          reservationId: orgRow?.reservation_id,
          wsReservationId: wsRow?.reservation_id,
          windowMinute: orgRow?.window_minute ?? windowMinute,
        };
      });
    } catch (err) {
      if (err instanceof QuotaDeniedError) {
        return { allowed: false, retryAfterMs: err.retryAfterMs, reason: err.reason };
      }
      throw err;
    }
  }

  try {
    // Offline/mocked unit-test fallback
    const orgRes = await query<{ request_count: number; reserved_tokens: number }>(
      `INSERT INTO public.ai_provider_quota_windows (quota_key, window_minute, request_count, reserved_tokens)
       VALUES ($1, $2, 1, $3)
       ON CONFLICT (quota_key, window_minute) DO UPDATE SET
         request_count = public.ai_provider_quota_windows.request_count + 1,
         reserved_tokens = public.ai_provider_quota_windows.reserved_tokens + EXCLUDED.reserved_tokens
       RETURNING request_count, reserved_tokens`,
      [params.orgQuotaKey, windowMinute, params.estimatedTokens]
    );
    const orgRow = orgRes.rows[0];
    if (orgRow && (orgRow.request_count > params.maxOrgRpm || orgRow.reserved_tokens > params.maxOrgTpm)) {
      const msLeft = 60_000 - (now.getTime() % 60_000);
      return { allowed: false, retryAfterMs: Math.max(200, msLeft), reason: 'org_quota_exceeded' };
    }

    const wsRes = await query<{ request_count: number }>(
      `INSERT INTO public.ai_provider_quota_windows (quota_key, window_minute, request_count, reserved_tokens)
       VALUES ($1, $2, 1, $3)
       ON CONFLICT (quota_key, window_minute) DO UPDATE SET
         request_count = public.ai_provider_quota_windows.request_count + 1,
         reserved_tokens = public.ai_provider_quota_windows.reserved_tokens + EXCLUDED.reserved_tokens
       RETURNING request_count`,
      [wsKey, windowMinute, params.estimatedTokens]
    );
    if (wsRes.rows[0] && wsRes.rows[0].request_count > params.maxWorkspaceRpm) {
      const msLeft = 60_000 - (now.getTime() % 60_000);
      return { allowed: false, retryAfterMs: Math.max(200, msLeft), reason: 'workspace_fair_share_exceeded' };
    }
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}

export async function reconcileActualTokenUsage(params: {
  orgQuotaKey: string;
  estimatedTokens: number;
  actualTokens: number;
  idempotencyKey?: string;
  windowMinute?: string;
  reservationId?: string;
  accountId?: string;
}): Promise<boolean> {
  if (!isMockedPool()) {
    if (!params.reservationId || !params.windowMinute) {
      throw new Error('reservationId and windowMinute are required for persistent quota reconciliation.');
    }
    const idempotencyKey = params.idempotencyKey ?? `reconcile:${params.reservationId}`;
    const res = await runServiceQuery<{ reconciled: boolean }>(
      'worker',
      `SELECT public.reconcile_ai_provider_quota($1, $2::timestamptz, $3, $4, $5::uuid, $6::uuid) AS reconciled`,
      [
        params.orgQuotaKey,
        params.windowMinute,
        params.actualTokens,
        idempotencyKey,
        params.reservationId,
        params.accountId ?? null,
      ]
    );
    return Boolean(res.rows[0]?.reconciled);
  }

  const windowMinute =
    params.windowMinute ??
    new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
  const delta = params.actualTokens - params.estimatedTokens;
  try {
    await query(
      `UPDATE public.ai_provider_quota_windows
       SET actual_tokens = actual_tokens + $3,
           reserved_tokens = GREATEST(0, reserved_tokens + $4)
       WHERE quota_key = $1 AND window_minute = $2`,
      [params.orgQuotaKey, windowMinute, params.actualTokens, delta]
    );
    return true;
  } catch {
    return false;
  }
}

export async function claimNextQueuedAiJob(workerId: string): Promise<{ id: string; account_id: string } | null> {
  try {
    const res = isMockedPool()
      ? await query<{ id: string; account_id: string }>(
          `WITH next_job AS (
             SELECT id FROM public.ai_request_queue
             WHERE status = 'queued' AND expires_at > NOW()
             ORDER BY created_at ASC
             LIMIT 1
             FOR UPDATE SKIP LOCKED
           )
           UPDATE public.ai_request_queue q
           SET status = 'claimed',
               worker_id = $1,
               attempts = q.attempts + 1,
               lease_expires_at = NOW() + INTERVAL '30 seconds',
               updated_at = NOW()
           FROM next_job
           WHERE q.id = next_job.id
           RETURNING q.id, q.account_id`,
          [workerId]
        )
      : await runServiceQuery<{ id: string; account_id: string }>(
          'worker',
          `SELECT id, account_id FROM public.claim_next_queued_ai_job($1, 30)`,
          [workerId]
        );
    return res.rows[0] ?? null;
  } catch {
    return null;
  }
}

export async function enqueueAiRequest(params: {
  accountId: string;
  provider: string;
  orgQuotaKey: string;
  estimatedTokens: number;
  idempotencyKey?: string;
}): Promise<{ id: string; deduplicated: boolean } | null> {
  try {
    const res = await query<{ id: string }>(
      `INSERT INTO public.ai_request_queue (account_id, provider, org_quota_key, estimated_tokens, idempotency_key)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (account_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [params.accountId, params.provider, params.orgQuotaKey, params.estimatedTokens, params.idempotencyKey ?? null]
    );
    if (res.rows[0]) return { id: res.rows[0].id, deduplicated: false };
    return { id: params.idempotencyKey ?? '', deduplicated: true };
  } catch {
    return null;
  }
}

export async function reconcileActualTokenPair(params: {
  accountId: string;
  orgQuotaKey: string;
  actualTokens: number;
  idempotencyKey: string;
  windowMinute: string;
  orgReservationId: string;
  wsReservationId?: string;
  requireWorkspaceReservation?: boolean;
}): Promise<boolean> {
  if (!params.orgReservationId) {
    throw new Error('Organization reservationId is required for pair reconciliation.');
  }
  const requireWs = params.requireWorkspaceReservation !== false;
  if (requireWs && !params.wsReservationId) {
    throw new Error('Workspace reservationId is required for pair reconciliation.');
  }
  if (isMockedPool()) return true;
  return await withServiceTransaction('worker', async (client) => {
    const orgRes = await client.query<{ reconciled: boolean }>(
      `SELECT public.reconcile_ai_provider_quota($1, $2::timestamptz, $3, $4, $5::uuid, $6::uuid) AS reconciled`,
      [
        params.orgQuotaKey,
        params.windowMinute,
        params.actualTokens,
        `${params.idempotencyKey}:reconcile:org`,
        params.orgReservationId,
        params.accountId,
      ]
    );
    if (!orgRes.rows[0]?.reconciled) {
      throw new Error('Organization quota reconciliation did not match an active reservation.');
    }
    if (params.wsReservationId) {
      const wsRes = await client.query<{ reconciled: boolean }>(
        `SELECT public.reconcile_ai_provider_quota($1, $2::timestamptz, $3, $4, $5::uuid, $6::uuid) AS reconciled`,
        [
          `ws:${params.accountId}`,
          params.windowMinute,
          params.actualTokens,
          `${params.idempotencyKey}:reconcile:ws`,
          params.wsReservationId,
          params.accountId,
        ]
      );
      if (!wsRes.rows[0]?.reconciled) {
        throw new Error('Workspace quota reconciliation did not match an active reservation.');
      }
    }
    return true;
  });
}

/**
 * Idempotently recovers a previously failed pair reconciliation without
 * invoking the external AI provider again. Distinguishes already-reconciled
 * matching requests from invalid/missing reservations.
 */
export async function recoverReconciliationPair(params: {
  accountId: string;
  orgQuotaKey: string;
  actualTokens: number;
  idempotencyKey: string;
  windowMinute: string;
  orgReservationId: string;
  wsReservationId: string;
}): Promise<'reconciled' | 'already_reconciled'> {
  if (isMockedPool()) return 'reconciled';
  return await withServiceTransaction('worker', async (client) => {
    const existing = await client.query<{
      id: string;
      status: string;
      quota_key: string;
      window_minute: string;
      account_id: string;
    }>(
      `SELECT id, status, quota_key, window_minute::text, account_id
       FROM public.ai_quota_reservations
       WHERE id IN ($1::uuid, $2::uuid)
       FOR UPDATE`,
      [params.orgReservationId, params.wsReservationId]
    );
    if (existing.rows.length !== 2) {
      throw new Error('One or both quota reservations were not found for recovery.');
    }
    const orgRow = existing.rows.find((r) => r.id === params.orgReservationId);
    const wsRow = existing.rows.find((r) => r.id === params.wsReservationId);
    const reqWindowMs = new Date(params.windowMinute).getTime();
    if (
      !orgRow ||
      !wsRow ||
      orgRow.account_id !== params.accountId ||
      wsRow.account_id !== params.accountId ||
      orgRow.quota_key !== params.orgQuotaKey ||
      wsRow.quota_key !== `ws:${params.accountId}` ||
      new Date(orgRow.window_minute).getTime() !== reqWindowMs ||
      new Date(wsRow.window_minute).getTime() !== reqWindowMs
    ) {
      throw new Error('Quota reservation recovery payload does not match stored records.');
    }
    if (orgRow.status === 'reconciled' && wsRow.status === 'reconciled') {
      // S03: Verify recorded reconciliation matches the requested token amount.
      const recCheck = await client.query<{ idempotency_key: string; actual_tokens: number }>(
        `SELECT idempotency_key, actual_tokens
         FROM public.ai_quota_reconciliations
         WHERE idempotency_key IN ($1, $2)`,
        [`${params.idempotencyKey}:reconcile:org`, `${params.idempotencyKey}:reconcile:ws`]
      );
      if (
        recCheck.rows.length !== 2 ||
        recCheck.rows.some((r) => Number(r.actual_tokens) !== params.actualTokens)
      ) {
        throw new Error('Already-reconciled reservation does not match requested recovery identity or token amount.');
      }
      return 'already_reconciled';
    }
    if (orgRow.status !== 'reserved' || wsRow.status !== 'reserved') {
      throw new Error(
        `Cannot recover reservation pair in statuses org=${orgRow.status}, ws=${wsRow.status}.`
      );
    }

    const orgRes = await client.query<{ reconciled: boolean }>(
      `SELECT public.reconcile_ai_provider_quota($1, $2::timestamptz, $3, $4, $5::uuid, $6::uuid) AS reconciled`,
      [
        params.orgQuotaKey,
        params.windowMinute,
        params.actualTokens,
        `${params.idempotencyKey}:reconcile:org`,
        params.orgReservationId,
        params.accountId,
      ]
    );
    if (!orgRes.rows[0]?.reconciled) {
      throw new Error('Organization quota reconciliation recovery failed.');
    }
    const wsRes = await client.query<{ reconciled: boolean }>(
      `SELECT public.reconcile_ai_provider_quota($1, $2::timestamptz, $3, $4, $5::uuid, $6::uuid) AS reconciled`,
      [
        `ws:${params.accountId}`,
        params.windowMinute,
        params.actualTokens,
        `${params.idempotencyKey}:reconcile:ws`,
        params.wsReservationId,
        params.accountId,
      ]
    );
    if (!wsRes.rows[0]?.reconciled) {
      throw new Error('Workspace quota reconciliation recovery failed.');
    }
    return 'reconciled';
  });
}

/**
 * Lists stale un-reconciled reservations older than `maxAgeMs` so workers
 * can reconcile or release abandoned reservations after a crash/restart.
 */
export async function findStaleAiQuotaReservations(
  maxAgeMs = 5 * 60_000,
  limit = 100
): Promise<
  Array<{
    id: string;
    account_id: string;
    quota_key: string;
    window_minute: string;
    estimated_tokens: number;
    idempotency_key: string | null;
    created_at: string;
  }>
> {
  if (isMockedPool()) return [];
  const cutoffIso = new Date(Date.now() - Math.max(0, maxAgeMs)).toISOString();
  const res = await runServiceQuery<{
    id: string;
    account_id: string;
    quota_key: string;
    window_minute: string;
    estimated_tokens: number;
    idempotency_key: string | null;
    created_at: string;
  }>(
    'worker',
    `SELECT id, account_id, quota_key, window_minute::text, estimated_tokens, idempotency_key, created_at::text
     FROM public.ai_quota_reservations
     WHERE status = 'reserved' AND created_at <= $1::timestamptz
     ORDER BY created_at ASC
     LIMIT $2`,
    [cutoffIso, limit]
  );
  return res.rows;
}

/**
 * Recovers an abandoned reservation pair either conservatively (reconcile with
 * estimatedTokens when provider outcome is succeeded/ambiguous) or by releasing
 * it (only when the provider is confirmed not to have been invoked).
 */
export async function recoverStaleAiQuotaReservation(params: {
  accountId: string;
  orgQuotaKey: string;
  idempotencyKey: string;
  windowMinute: string;
  orgReservationId: string;
  wsReservationId: string;
  estimatedTokens: number;
  outcome: 'reconcile_estimated' | 'release';
}): Promise<'reconciled' | 'already_reconciled' | 'released'> {
  if (params.outcome === 'reconcile_estimated') {
    return await recoverReconciliationPair({
      accountId: params.accountId,
      orgQuotaKey: params.orgQuotaKey,
      actualTokens: params.estimatedTokens,
      idempotencyKey: params.idempotencyKey,
      windowMinute: params.windowMinute,
      orgReservationId: params.orgReservationId,
      wsReservationId: params.wsReservationId,
    });
  }
  await releasePersistentQuotaPair(params.orgReservationId, params.wsReservationId);
  return 'released';
}

/**
 * S04: Classifies provider errors so ambiguous timeouts/disconnects/5xx errors
 * are treated as `uncertain` (conservatively retained) rather than safely
 * released as `failed_before_charge`.
 */
export function classifyProviderFailure(err: unknown): 'failed_before_charge' | 'uncertain' {
  if (err instanceof AiError) {
    const preChargeCodes = new Set([
      'invalid_key',
      'invalid_request',
      'model_not_found',
      'auth_error',
      'content_policy',
      'bad_request',
      'rate_limited',
      'duplicate_request',
    ]);
    // O04: Only confirmed pre-charge codes or explicit 401/429 are treated as
    // zero-consumption rejections; generic 400/403/404/408/409/422/5xx are uncertain.
    const confirmedPreChargeStatuses = new Set([401, 429]);
    if (preChargeCodes.has(err.code) || confirmedPreChargeStatuses.has(err.status)) {
      return 'failed_before_charge';
    }
    return 'uncertain';
  }
  return 'uncertain';
}

export interface OutboxFence {
  claimToken: string;
  version: number;
}

/**
 * M9.2.4 Priority 2: Renews the execution lease only if this caller still owns
 * the matching `claim_token` and monotonic `version`. Returns `false` if another
 * worker reclaimed or resolved the request.
 */
export async function renewOutboxExecutionLease(
  idempotencyKey: string | undefined,
  fence: OutboxFence,
  leaseSeconds = 60
): Promise<boolean> {
  if (!idempotencyKey || isMockedPool()) return true;
  const leaseUntilIso = new Date(Date.now() + Math.max(10, leaseSeconds) * 1000).toISOString();
  const res = await runServiceQuery(
    'worker',
    `UPDATE public.ai_accounting_outbox
     SET lease_expires_at = $4::timestamptz,
         updated_at = now()
     WHERE idempotency_key = $1
       AND claim_token = $2::uuid
       AND version = $3
       AND lease_expires_at IS NOT NULL
       AND lease_expires_at > now()
       AND accounting_status IN ('reserved', 'accounting_pending')`,
    [idempotencyKey, fence.claimToken, fence.version, leaseUntilIso]
  );
  return (res.rowCount ?? 0) === 1;
}

/**
 * M9.2.4 Priority 1: Atomically locks the outbox row, validates `claim_token`
 * and `version` BEFORE any quota mutation, reconciles BOTH org and workspace
 * reservations, and updates the outbox row to `reconciled` in one transaction.
 */
export async function reconcileOutboxFenced(params: {
  idempotencyKey: string;
  fence: OutboxFence;
  actualTokens: number;
  providerOutcome?: 'succeeded' | 'uncertain';
  usageSource?: 'actual' | 'estimated_missing_usage' | 'estimated_uncertain';
}): Promise<{ outcome: 'reconciled' | 'already_reconciled' | 'fenced' }> {
  if (isMockedPool()) return { outcome: 'reconciled' };
  return await withServiceTransaction('worker', async (client) => {
    const lockRes = await client.query<{
      id: string;
      account_id: string;
      org_quota_key: string;
      org_reservation_id: string;
      ws_reservation_id: string;
      window_minute: string;
      actual_tokens: number | null;
      usage_source: string;
      provider_outcome: string;
      accounting_status: string;
      claim_token: string | null;
      version: string;
      lease_valid: boolean;
    }>(
      `SELECT id, account_id, org_quota_key, org_reservation_id, ws_reservation_id,
              window_minute::text, actual_tokens, usage_source, provider_outcome,
              accounting_status, claim_token, version::text,
              (lease_expires_at IS NOT NULL AND lease_expires_at > now()) AS lease_valid
       FROM public.ai_accounting_outbox
       WHERE idempotency_key = $1
       FOR UPDATE`,
      [params.idempotencyKey]
    );
    const row = lockRes.rows[0];
    if (
      !row ||
      !row.lease_valid ||
      row.claim_token !== params.fence.claimToken ||
      Number(row.version) !== params.fence.version ||
      !['reserved', 'accounting_pending'].includes(row.accounting_status)
    ) {
      return { outcome: 'fenced' as const };
    }

    const rsvCheck = await client.query<{
      id: string;
      status: string;
      account_id: string;
      quota_key: string;
      window_minute: string;
    }>(
      `SELECT id, status, account_id, quota_key, window_minute::text
       FROM public.ai_quota_reservations
       WHERE id IN ($1::uuid, $2::uuid)
       FOR UPDATE`,
      [row.org_reservation_id, row.ws_reservation_id]
    );
    if (rsvCheck.rows.length !== 2) {
      throw new Error('One or both quota reservations were not found inside fenced reconciliation.');
    }
    const orgRow = rsvCheck.rows.find((r) => r.id === row.org_reservation_id);
    const wsRow = rsvCheck.rows.find((r) => r.id === row.ws_reservation_id);
    const reqWinMs = new Date(row.window_minute).getTime();
    if (
      !orgRow ||
      !wsRow ||
      orgRow.account_id !== row.account_id ||
      wsRow.account_id !== row.account_id ||
      orgRow.quota_key !== row.org_quota_key ||
      wsRow.quota_key !== `ws:${row.account_id}` ||
      new Date(orgRow.window_minute).getTime() !== reqWinMs ||
      new Date(wsRow.window_minute).getTime() !== reqWinMs
    ) {
      throw new Error('Quota reservation identity mismatch inside fenced reconciliation.');
    }

    let outcome: 'reconciled' | 'already_reconciled' = 'reconciled';
    if (orgRow.status === 'reconciled' && wsRow.status === 'reconciled') {
      const recCheck = await client.query<{ actual_tokens: number }>(
        `SELECT actual_tokens FROM public.ai_quota_reconciliations WHERE idempotency_key IN ($1, $2)`,
        [`${params.idempotencyKey}:reconcile:org`, `${params.idempotencyKey}:reconcile:ws`]
      );
      if (
        recCheck.rows.length !== 2 ||
        recCheck.rows.some((r) => Number(r.actual_tokens) !== params.actualTokens)
      ) {
        throw new Error('Already-reconciled reservations do not match fenced recovery token amount.');
      }
      outcome = 'already_reconciled';
    } else if (orgRow.status === 'reserved' && wsRow.status === 'reserved') {
      const orgRec = await client.query<{ reconciled: boolean }>(
        `SELECT public.reconcile_ai_provider_quota($1, $2::timestamptz, $3, $4, $5::uuid, $6::uuid) AS reconciled`,
        [
          row.org_quota_key,
          row.window_minute,
          params.actualTokens,
          `${params.idempotencyKey}:reconcile:org`,
          row.org_reservation_id,
          row.account_id,
        ]
      );
      if (!orgRec.rows[0]?.reconciled) {
        throw new Error('Organization quota reconciliation failed inside fenced transaction.');
      }
      const wsRec = await client.query<{ reconciled: boolean }>(
        `SELECT public.reconcile_ai_provider_quota($1, $2::timestamptz, $3, $4, $5::uuid, $6::uuid) AS reconciled`,
        [
          `ws:${row.account_id}`,
          row.window_minute,
          params.actualTokens,
          `${params.idempotencyKey}:reconcile:ws`,
          row.ws_reservation_id,
          row.account_id,
        ]
      );
      if (!wsRec.rows[0]?.reconciled) {
        throw new Error('Workspace quota reconciliation failed inside fenced transaction.');
      }
    } else {
      throw new Error(
        `Cannot fenced-reconcile reservation pair in statuses org=${orgRow.status}, ws=${wsRow.status}.`
      );
    }

    const upd = await client.query(
      `UPDATE public.ai_accounting_outbox
       SET provider_outcome = COALESCE($2, provider_outcome),
           accounting_status = 'reconciled',
           actual_tokens = $3,
           usage_source = COALESCE($4, usage_source),
           last_error = NULL,
           resolved_at = now(),
           worker_id = NULL,
           claim_token = NULL,
           lease_expires_at = NULL,
           version = version + 1,
           updated_at = now()
       WHERE id = $1::uuid AND claim_token = $5::uuid AND version = $6`,
      [
        row.id,
        params.providerOutcome ?? null,
        params.actualTokens,
        params.usageSource ?? null,
        params.fence.claimToken,
        params.fence.version,
      ]
    );
    if ((upd.rowCount ?? 0) !== 1) {
      throw new Error('Fenced outbox reconciliation update affected unexpected row count.');
    }
    return { outcome };
  });
}

/**
 * M9.2.4 Priority 1: Atomically locks the outbox row, validates `claim_token`
 * and `version` BEFORE releasing reservations, releases BOTH org and workspace
 * reservations idempotently, and marks the outbox row `released`.
 */
export async function releaseOutboxFenced(params: {
  idempotencyKey: string;
  fence: OutboxFence;
  lastError?: string | null;
}): Promise<{ outcome: 'released' | 'already_released' | 'fenced' }> {
  if (isMockedPool()) return { outcome: 'released' };
  return await withServiceTransaction('worker', async (client) => {
    const lockRes = await client.query<{
      id: string;
      account_id: string;
      org_quota_key: string;
      org_reservation_id: string;
      ws_reservation_id: string;
      window_minute: string;
      accounting_status: string;
      claim_token: string | null;
      version: string;
      lease_valid: boolean;
    }>(
      `SELECT id, account_id, org_quota_key, org_reservation_id, ws_reservation_id,
              window_minute::text, accounting_status, claim_token, version::text,
              (lease_expires_at IS NOT NULL AND lease_expires_at > now()) AS lease_valid
       FROM public.ai_accounting_outbox
       WHERE idempotency_key = $1
       FOR UPDATE`,
      [params.idempotencyKey]
    );
    const row = lockRes.rows[0];
    if (
      !row ||
      !row.lease_valid ||
      row.claim_token !== params.fence.claimToken ||
      Number(row.version) !== params.fence.version ||
      !['reserved', 'accounting_pending'].includes(row.accounting_status)
    ) {
      return { outcome: 'fenced' as const };
    }

    // O06: Equivalent reservation identity validation on release path
    const rsvRes = await client.query<{
      id: string;
      status: string;
      account_id: string;
      quota_key: string;
      window_minute: string;
    }>(
      `SELECT id, status, account_id, quota_key, window_minute::text
       FROM public.ai_quota_reservations
       WHERE id IN ($1::uuid, $2::uuid)
       FOR UPDATE`,
      [row.org_reservation_id, row.ws_reservation_id]
    );
    if (rsvRes.rows.length !== 2) {
      throw new Error('One or both quota reservations were not found inside fenced release.');
    }
    const orgRow = rsvRes.rows.find((r) => r.id === row.org_reservation_id);
    const wsRow = rsvRes.rows.find((r) => r.id === row.ws_reservation_id);
    const reqWinMs = new Date(row.window_minute).getTime();
    if (
      !orgRow ||
      !wsRow ||
      orgRow.account_id !== row.account_id ||
      wsRow.account_id !== row.account_id ||
      orgRow.quota_key !== row.org_quota_key ||
      wsRow.quota_key !== `ws:${row.account_id}` ||
      new Date(orgRow.window_minute).getTime() !== reqWinMs ||
      new Date(wsRow.window_minute).getTime() !== reqWinMs
    ) {
      throw new Error('Quota reservation identity mismatch inside fenced release.');
    }
    let outcome: 'released' | 'already_released' = 'released';

    if (orgRow.status === 'released' && wsRow.status === 'released') {
      outcome = 'already_released';
    } else if (orgRow.status === 'reserved' && wsRow.status === 'reserved') {
      const orgRel = await client.query<{ released: boolean }>(
        `SELECT public.release_ai_provider_quota($1::uuid) AS released`,
        [row.org_reservation_id]
      );
      if (!orgRel.rows[0]?.released) {
        throw new Error('Organization quota release returned false inside fenced transaction.');
      }
      const wsRel = await client.query<{ released: boolean }>(
        `SELECT public.release_ai_provider_quota($1::uuid) AS released`,
        [row.ws_reservation_id]
      );
      if (!wsRel.rows[0]?.released) {
        throw new Error('Workspace quota release returned false inside fenced transaction.');
      }
    } else {
      throw new Error(
        `Cannot fenced-release reservation pair in statuses org=${orgRow.status}, ws=${wsRow.status}.`
      );
    }

    const upd = await client.query(
      `UPDATE public.ai_accounting_outbox
       SET provider_outcome = 'failed_before_charge',
           accounting_status = 'released',
           usage_source = 'none',
           last_error = $2,
           resolved_at = now(),
           worker_id = NULL,
           claim_token = NULL,
           lease_expires_at = NULL,
           version = version + 1,
           updated_at = now()
       WHERE id = $1::uuid AND claim_token = $3::uuid AND version = $4`,
      [row.id, params.lastError ?? null, params.fence.claimToken, params.fence.version]
    );
    if ((upd.rowCount ?? 0) !== 1) {
      throw new Error('Fenced outbox release update affected unexpected row count.');
    }
    return { outcome };
  });
}

async function claimOutboxExecutionLease(
  idempotencyKey: string | undefined,
  ownerId: string,
  leaseSeconds = 60
): Promise<OutboxFence | null> {
  if (!idempotencyKey || isMockedPool()) {
    return { claimToken: crypto.randomUUID(), version: 1 };
  }
  const claimToken = crypto.randomUUID();
  const leaseUntilIso = new Date(Date.now() + Math.max(10, leaseSeconds) * 1000).toISOString();
  const res = await runServiceQuery<{ claim_token: string; version: string }>(
    'worker',
    `UPDATE public.ai_accounting_outbox
     SET provider_outcome = 'in_progress',
         worker_id = $2,
         claim_token = $3::uuid,
         version = version + 1,
         lease_expires_at = $4::timestamptz,
         updated_at = now()
     WHERE idempotency_key = $1
       AND accounting_status = 'reserved'
       AND provider_outcome = 'reserved'
       AND (lease_expires_at IS NULL OR lease_expires_at <= now())
     RETURNING claim_token, version::text`,
    [idempotencyKey, ownerId, claimToken, leaseUntilIso]
  );
  const row = res.rows[0];
  if (!row) return null;
  return { claimToken: row.claim_token, version: Number(row.version) };
}

async function updateOutboxState(
  idempotencyKey: string | undefined,
  fields: {
    providerOutcome?: 'reserved' | 'in_progress' | 'succeeded' | 'failed_before_charge' | 'uncertain';
    accountingStatus?: 'reserved' | 'accounting_pending' | 'reconciled' | 'released' | 'terminal_failure';
    actualTokens?: number | null;
    usageSource?: 'pending' | 'actual' | 'estimated_missing_usage' | 'estimated_uncertain' | 'none';
    lastError?: string | null;
    nextRetryDelayMs?: number;
    resolved?: boolean;
    releaseLease?: boolean;
  },
  fence?: OutboxFence
): Promise<boolean> {
  if (!idempotencyKey || isMockedPool()) return true;
  const sets: string[] = ['updated_at = now()', 'version = version + 1'];
  const vals: unknown[] = [idempotencyKey];
  if (fields.providerOutcome !== undefined) {
    vals.push(fields.providerOutcome);
    sets.push(`provider_outcome = $${vals.length}`);
  }
  if (fields.accountingStatus !== undefined) {
    vals.push(fields.accountingStatus);
    sets.push(`accounting_status = $${vals.length}`);
  }
  if (fields.actualTokens !== undefined) {
    vals.push(fields.actualTokens);
    sets.push(`actual_tokens = $${vals.length}`);
  }
  if (fields.usageSource !== undefined) {
    vals.push(fields.usageSource);
    sets.push(`usage_source = $${vals.length}`);
  }
  if (fields.lastError !== undefined) {
    vals.push(fields.lastError ? fields.lastError.slice(0, 500) : null);
    sets.push(`last_error = $${vals.length}`);
  }
  if (fields.nextRetryDelayMs !== undefined) {
    vals.push(new Date(Date.now() + Math.max(0, fields.nextRetryDelayMs)).toISOString());
    sets.push(`next_retry_at = $${vals.length}::timestamptz`);
  }
  if (fields.resolved) {
    sets.push('resolved_at = now()');
    sets.push('worker_id = NULL');
    sets.push('claim_token = NULL');
    sets.push('lease_expires_at = NULL');
  } else if (fields.releaseLease) {
    sets.push('worker_id = NULL');
    sets.push('claim_token = NULL');
    sets.push('lease_expires_at = NULL');
  }
  let where = 'idempotency_key = $1';
  if (fence) {
    vals.push(fence.claimToken);
    where += ` AND claim_token = $${vals.length}::uuid`;
    vals.push(fence.version);
    where += ` AND version = $${vals.length}`;
  }
  const res = await runServiceQuery(
    'worker',
    `UPDATE public.ai_accounting_outbox SET ${sets.join(', ')} WHERE ${where}`,
    vals
  );
  if (fence && (res.rowCount ?? 0) === 1) {
    fence.version += 1;
  }
  return (res.rowCount ?? 0) === 1;
}

/**
 * Claims and processes due or stale rows from `public.ai_accounting_outbox`
 * using `FOR UPDATE SKIP LOCKED` for safe concurrent worker execution.
 *
 * - `succeeded`: retries idempotent pair reconciliation without re-invoking provider.
 * - `failed_before_charge`: retries pair release.
 * - stale `in_progress`: marks `uncertain` and conservatively reconciles `estimated_tokens`.
 * - stale `reserved`: safely releases (provider never started).
 */
export async function processAiAccountingOutboxBatch(
  workerId: string,
  opts: { limit?: number; staleMs?: number; leaseSeconds?: number } = {}
): Promise<{
  claimed: number;
  reconciled: number;
  alreadyReconciled: number;
  released: number;
  uncertainReconciled: number;
  fenced: number;
  failed: number;
}> {
  const summary = {
    claimed: 0,
    reconciled: 0,
    alreadyReconciled: 0,
    released: 0,
    uncertainReconciled: 0,
    fenced: 0,
    failed: 0,
  };
  if (isMockedPool()) return summary;

  const limit = opts.limit ?? 20;
  const staleCutoffIso = new Date(Date.now() - Math.max(0, opts.staleMs ?? 5 * 60_000)).toISOString();
  const leaseUntilIso = new Date(Date.now() + Math.max(5, opts.leaseSeconds ?? 30) * 1000).toISOString();

  for (let i = 0; i < limit; i++) {
    const claimToken = crypto.randomUUID();
    const claimed = await withServiceTransaction('worker', async (client) => {
      const res = await client.query<{
        id: string;
        idempotency_key: string;
        account_id: string;
        org_quota_key: string;
        org_reservation_id: string;
        ws_reservation_id: string;
        window_minute: string;
        estimated_tokens: number;
        actual_tokens: number | null;
        usage_source: string;
        provider_outcome: string;
        accounting_status: string;
        retry_count: number;
        max_retries: number;
        claim_token: string;
        version: string;
      }>(
        `WITH candidate AS (
           SELECT id
           FROM public.ai_accounting_outbox
           WHERE (lease_expires_at IS NULL OR lease_expires_at <= now())
             AND (
               (accounting_status = 'accounting_pending' AND (next_retry_at IS NULL OR next_retry_at <= now()))
               OR (accounting_status = 'reserved' AND updated_at <= $1::timestamptz)
             )
           ORDER BY updated_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE public.ai_accounting_outbox o
         SET worker_id = $2,
             claim_token = $4::uuid,
             version = o.version + 1,
             lease_expires_at = $3::timestamptz,
             updated_at = now()
         FROM candidate
         WHERE o.id = candidate.id
         RETURNING o.id, o.idempotency_key, o.account_id, o.org_quota_key,
                   o.org_reservation_id, o.ws_reservation_id, o.window_minute::text,
                   o.estimated_tokens, o.actual_tokens, o.usage_source,
                   o.provider_outcome, o.accounting_status, o.retry_count, o.max_retries,
                   o.claim_token, o.version::text`,
        [staleCutoffIso, workerId, leaseUntilIso, claimToken]
      );
      return res.rows[0] ?? null;
    });

    if (!claimed) break;
    summary.claimed++;
    const fence: OutboxFence = { claimToken: claimed.claim_token, version: Number(claimed.version) };

    try {
      if (claimed.provider_outcome === 'failed_before_charge') {
        const res = await releaseOutboxFenced({
          idempotencyKey: claimed.idempotency_key,
          fence,
        });
        if (res.outcome === 'fenced') summary.fenced++;
        else summary.released++;
      } else if (claimed.provider_outcome === 'reserved') {
        const res = await releaseOutboxFenced({
          idempotencyKey: claimed.idempotency_key,
          fence,
          lastError: 'stale_unstarted_reservation_released',
        });
        if (res.outcome === 'fenced') summary.fenced++;
        else summary.released++;
      } else if (claimed.provider_outcome === 'in_progress' || claimed.provider_outcome === 'uncertain') {
        const res = await reconcileOutboxFenced({
          idempotencyKey: claimed.idempotency_key,
          fence,
          actualTokens: claimed.estimated_tokens,
          providerOutcome: 'uncertain',
          usageSource: 'estimated_uncertain',
        });
        if (res.outcome === 'fenced') summary.fenced++;
        else if (res.outcome === 'reconciled') summary.uncertainReconciled++;
        else summary.alreadyReconciled++;
      } else {
        const tokens = claimed.actual_tokens ?? claimed.estimated_tokens;
        const res = await reconcileOutboxFenced({
          idempotencyKey: claimed.idempotency_key,
          fence,
          actualTokens: tokens,
        });
        if (res.outcome === 'fenced') summary.fenced++;
        else if (res.outcome === 'reconciled') summary.reconciled++;
        else summary.alreadyReconciled++;
      }
    } catch (err) {
      summary.failed++;
      const nextRetry = claimed.retry_count + 1;
      const terminal = nextRetry >= claimed.max_retries;
      const backoffMs = Math.min(300_000, 1000 * Math.pow(2, nextRetry));
      // S03: Fenced failure update — expired worker cannot overwrite newer state.
      await runServiceQuery(
        'worker',
        `UPDATE public.ai_accounting_outbox
         SET retry_count = $2,
             accounting_status = $3,
             last_error = $4,
             next_retry_at = $5::timestamptz,
             worker_id = NULL,
             claim_token = NULL,
             version = version + 1,
             lease_expires_at = NULL,
             updated_at = now()
         WHERE id = $1::uuid AND claim_token = $6::uuid AND version = $7`,
        [
          claimed.id,
          nextRetry,
          terminal ? 'terminal_failure' : 'accounting_pending',
          (err instanceof Error ? err.message : String(err)).slice(0, 500),
          terminal ? null : new Date(Date.now() + backoffMs).toISOString(),
          fence.claimToken,
          fence.version,
        ]
      ).catch(() => {});
    }
  }
  return summary;
}

function assertNotAlreadyReserved(
  reservation: { alreadyReserved?: boolean },
  stableKey: string
): void {
  if (reservation.alreadyReserved) {
    throw new AiError(
      `Duplicate AI request already in progress or completed for idempotency key "${stableKey}"`,
      {
        code: 'duplicate_request',
        status: 409,
      }
    );
  }
}

export async function executeManagedAiRequest<T>(
  params: ManagedAiRequestParams<T>
): Promise<T & { usage?: AiUsage | null }> {
  const maxRetries = params.maxRetries ?? 2;
  const est = params.estimatedTokens ?? 800;
  const orgKey = params.orgQuotaKey ?? `global:${params.provider}`;
  const maxOrgRpm = params.maxOrgRpm ?? (Number(process.env.AI_PROVIDER_MAX_RPM) || DEFAULT_ORG_RPM);
  const maxOrgTpm = params.maxOrgTpm ?? (Number(process.env.AI_PROVIDER_MAX_TPM) || DEFAULT_ORG_TPM);
  const maxWsRpm = params.maxWorkspaceRpm ?? (Number(process.env.AI_WORKSPACE_MAX_RPM) || DEFAULT_WORKSPACE_RPM);

  const enforceQuota = Boolean(params.accountId && (!process.env.VITEST || params.enforceQuota));
  const stableKey = params.idempotencyKey ?? crypto.randomUUID();
  let reservation:
    | {
        allowed: boolean;
        alreadyReserved?: boolean;
        retryAfterMs?: number;
        reason?: string;
        reservationId?: string;
        wsReservationId?: string;
        windowMinute?: string;
      }
    | undefined;

  if (enforceQuota && params.accountId) {
    reservation = await tryReservePersistentQuota({
      accountId: params.accountId,
      orgQuotaKey: orgKey,
      estimatedTokens: est,
      maxOrgRpm,
      maxOrgTpm,
      maxWorkspaceRpm: maxWsRpm,
      idempotencyKey: stableKey,
      now: params.now,
    });
    assertNotAlreadyReserved(reservation, stableKey);
    if (!reservation.allowed) {
      const maxWait = params.maxQuotaWaitMs ?? 15_000;
      if (params.waitOnQuota !== false && reservation.retryAfterMs && reservation.retryAfterMs <= maxWait) {
        await new Promise((r) => setTimeout(r, reservation!.retryAfterMs));
        reservation = await tryReservePersistentQuota({
          accountId: params.accountId,
          orgQuotaKey: orgKey,
          estimatedTokens: est,
          maxOrgRpm,
          maxOrgTpm,
          maxWorkspaceRpm: maxWsRpm,
          idempotencyKey: stableKey,
          now: params.now,
        });
        assertNotAlreadyReserved(reservation, stableKey);
      }
      if (!reservation.allowed) {
        throw new AiError(
          `AI quota denied (${reservation.reason ?? 'limit_exceeded'})`,
          {
            code: 'rate_limited',
            status: 429,
            retryAfterMs: reservation.retryAfterMs ?? 1000,
          }
        );
      }
    }
  }

  // S02: Acquire execution lease once before entering the provider retry loop.
  let execFence: OutboxFence | undefined;
  if (enforceQuota && reservation?.reservationId) {
    const acquired = await claimOutboxExecutionLease(stableKey, `exec:${process.pid}`);
    if (!acquired) {
      throw new AiError(
        `AI request "${stableKey}" is already claimed, released, or resolved by another worker`,
        { code: 'duplicate_request', status: 409 }
      );
    }
    execFence = acquired;
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // M9.2.4 Priority 2: Validate/renew execution lease before EVERY provider invocation & retry.
    if (enforceQuota && execFence) {
      const renewed = await renewOutboxExecutionLease(stableKey, execFence, 60);
      if (!renewed) {
        throw new AiError(
          `AI execution lease for "${stableKey}" expired or was superseded before provider invocation`,
          { code: 'duplicate_request', status: 409 }
        );
      }
    }
    let providerSucceeded = false;
    // O04: Periodic execution lease renewal while provider call is in flight (no DB tx held open).
    let renewalLost = false;
    let renewTimer: ReturnType<typeof setInterval> | undefined;
    if (enforceQuota && execFence) {
      renewTimer = setInterval(() => {
        void renewOutboxExecutionLease(stableKey, execFence!, 60).then((ok) => {
          if (!ok) renewalLost = true;
        }).catch(() => {});
      }, 20_000);
      if (typeof renewTimer.unref === 'function') renewTimer.unref();
    }
    try {
      const res = await params.fn();
      providerSucceeded = true;
      if (enforceQuota && params.accountId && reservation?.reservationId && reservation?.windowMinute) {
        const hasActualUsage =
          res.usage?.totalTokens !== undefined && res.usage?.totalTokens !== null;
        const tokensToReconcile = hasActualUsage ? res.usage!.totalTokens : est;
        const usageSource: 'actual' | 'estimated_missing_usage' = hasActualUsage
          ? 'actual'
          : 'estimated_missing_usage';
        if (execFence) {
          // O03: Durably persist actual usage & succeeded outcome BEFORE attempting settlement
          // so any transient settlement error preserves the exact actual token count for recovery.
          const persisted = await updateOutboxState(
            stableKey,
            {
              providerOutcome: 'succeeded',
              accountingStatus: 'accounting_pending',
              actualTokens: tokensToReconcile,
              usageSource,
            },
            execFence
          );
          if (!persisted || renewalLost) {
            throw new AiAccountingPendingError(
              `Provider succeeded but outbox execution lease for "${stableKey}" was superseded by recovery.`,
              {
                accountId: params.accountId,
                orgQuotaKey: orgKey,
                idempotencyKey: stableKey,
                windowMinute: reservation.windowMinute,
                orgReservationId: reservation.reservationId,
                wsReservationId: reservation.wsReservationId,
                estimatedTokens: est,
                actualTokens: tokensToReconcile,
                usageSource,
                failedAt: new Date().toISOString(),
                lastError: 'execution_lease_superseded',
              }
            );
          }
          try {
            const fencedRec = await reconcileOutboxFenced({
              idempotencyKey: stableKey,
              fence: execFence,
              actualTokens: tokensToReconcile,
              providerOutcome: 'succeeded',
              usageSource,
            });
            if (fencedRec.outcome === 'fenced') {
              throw new AiAccountingPendingError(
                `Provider succeeded but outbox execution lease for "${stableKey}" was superseded during settlement.`,
                {
                  accountId: params.accountId,
                  orgQuotaKey: orgKey,
                  idempotencyKey: stableKey,
                  windowMinute: reservation.windowMinute,
                  orgReservationId: reservation.reservationId,
                  wsReservationId: reservation.wsReservationId,
                  estimatedTokens: est,
                  actualTokens: tokensToReconcile,
                  usageSource,
                  failedAt: new Date().toISOString(),
                  lastError: 'execution_lease_superseded',
                }
              );
            }
          } catch (acctErr) {
            if (acctErr instanceof AiAccountingPendingError) throw acctErr;
            await updateOutboxState(
              stableKey,
              {
                accountingStatus: 'accounting_pending',
                lastError: acctErr instanceof Error ? acctErr.message : String(acctErr),
                nextRetryDelayMs: 5_000,
                releaseLease: true,
              },
              execFence
            ).catch(() => {});
            throw new AiAccountingPendingError(
              acctErr instanceof Error
                ? `Provider succeeded but quota reconciliation is pending recovery: ${acctErr.message}`
                : 'Provider succeeded but quota reconciliation is pending recovery.',
              {
                accountId: params.accountId,
                orgQuotaKey: orgKey,
                idempotencyKey: stableKey,
                windowMinute: reservation.windowMinute,
                orgReservationId: reservation.reservationId,
                wsReservationId: reservation.wsReservationId,
                estimatedTokens: est,
                actualTokens: tokensToReconcile,
                usageSource,
                failedAt: new Date().toISOString(),
                lastError: acctErr instanceof Error ? acctErr.message : String(acctErr),
              },
              acctErr
            );
          }
          return res;
        }
        const transitioned = await updateOutboxState(
          stableKey,
          {
            providerOutcome: 'succeeded',
            accountingStatus: 'accounting_pending',
            actualTokens: tokensToReconcile,
            usageSource,
          },
          execFence
        );
        if (!transitioned) {
          throw new AiAccountingPendingError(
            `Provider succeeded but outbox execution lease for "${stableKey}" was superseded by recovery.`,
            {
              accountId: params.accountId,
              orgQuotaKey: orgKey,
              idempotencyKey: stableKey,
              windowMinute: reservation.windowMinute,
              orgReservationId: reservation.reservationId,
              wsReservationId: reservation.wsReservationId,
              estimatedTokens: est,
              actualTokens: tokensToReconcile,
              usageSource,
              failedAt: new Date().toISOString(),
              lastError: 'execution_lease_superseded',
            }
          );
        }
        try {
          await reconcileActualTokenPair({
            accountId: params.accountId,
            orgQuotaKey: orgKey,
            actualTokens: tokensToReconcile,
            idempotencyKey: stableKey,
            windowMinute: reservation.windowMinute,
            orgReservationId: reservation.reservationId,
            wsReservationId: reservation.wsReservationId,
            requireWorkspaceReservation: true,
          });
          await updateOutboxState(
            stableKey,
            {
              accountingStatus: 'reconciled',
              lastError: null,
              resolved: true,
            },
            execFence
          );
        } catch (acctErr) {
          await updateOutboxState(
            stableKey,
            {
              accountingStatus: 'accounting_pending',
              lastError: acctErr instanceof Error ? acctErr.message : String(acctErr),
              nextRetryDelayMs: 5_000,
              releaseLease: true,
            },
            execFence
          ).catch(() => {});
          throw new AiAccountingPendingError(
            acctErr instanceof Error
              ? `Provider succeeded but quota reconciliation is pending recovery: ${acctErr.message}`
              : 'Provider succeeded but quota reconciliation is pending recovery.',
            {
              accountId: params.accountId,
              orgQuotaKey: orgKey,
              idempotencyKey: stableKey,
              windowMinute: reservation.windowMinute,
              orgReservationId: reservation.reservationId,
              wsReservationId: reservation.wsReservationId,
              estimatedTokens: est,
              actualTokens: tokensToReconcile,
              usageSource,
              failedAt: new Date().toISOString(),
              lastError: acctErr instanceof Error ? acctErr.message : String(acctErr),
            },
            acctErr
          );
        }
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (providerSucceeded) {
        // Provider already executed & incurred charges: surface accounting failure without releasing or retrying
        throw err;
      }
      const isRateLimited = err instanceof AiError && err.code === 'rate_limited';
      if (!isRateLimited || attempt === maxRetries) {
        if (enforceQuota && reservation?.reservationId) {
          // O01: Route EVERY persistent managed-request release through releaseOutboxFenced().
          const outcome = classifyProviderFailure(err);
          if (outcome === 'failed_before_charge') {
            if (execFence) {
              try {
                await releaseOutboxFenced({
                  idempotencyKey: stableKey,
                  fence: execFence,
                  lastError: err instanceof Error ? err.message : String(err),
                });
              } catch (relErr) {
                await updateOutboxState(
                  stableKey,
                  {
                    providerOutcome: 'failed_before_charge',
                    accountingStatus: 'accounting_pending',
                    lastError: relErr instanceof Error ? relErr.message : String(relErr),
                    nextRetryDelayMs: 5_000,
                    releaseLease: true,
                  },
                  execFence
                ).catch(() => {});
              }
            }
          } else {
            // Uncertain outcome (network timeout, disconnect, 408/409/422, 5xx, unknown error)
            await updateOutboxState(
              stableKey,
              {
                providerOutcome: 'uncertain',
                accountingStatus: 'accounting_pending',
                actualTokens: est,
                usageSource: 'estimated_uncertain',
                lastError: err instanceof Error ? err.message : String(err),
                nextRetryDelayMs: 0,
                releaseLease: true,
              },
              execFence
            ).catch(() => {});
          }
        }
        throw err;
      }
      const retryAfter = err instanceof AiError && err.retryAfterMs ? err.retryAfterMs : 0;
      const baseMs = Number(process.env.AI_PROVIDER_BASE_BACKOFF_MS) || 1500;
      const maxMs = Number(process.env.AI_PROVIDER_MAX_BACKOFF_MS) || 15000;
      const exp = Math.min(maxMs, baseMs * Math.pow(2, attempt));
      const jitter = Math.floor(Math.random() * 400);
      await new Promise((r) => setTimeout(r, Math.min(maxMs, Math.max(retryAfter, exp + jitter))));
    } finally {
      if (renewTimer) clearInterval(renewTimer);
    }
  }
  throw lastErr;
}
