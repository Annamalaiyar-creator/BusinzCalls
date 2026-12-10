import crypto from 'node:crypto';
import { query } from '@/lib/db/pool';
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
  fn: () => Promise<T & { usage?: AiUsage | null }>;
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

export async function releasePersistentQuota(reservationId?: string | null): Promise<void> {
  if (!reservationId || isMockedPool()) return;
  try {
    await runServiceQuery(
      'worker',
      `SELECT public.release_ai_provider_quota($1::uuid)`,
      [reservationId]
    );
  } catch {
    // Non-fatal in offline tests
  }
}

export async function tryReservePersistentQuota(params: {
  accountId: string;
  orgQuotaKey: string;
  estimatedTokens: number;
  maxOrgRpm: number;
  maxOrgTpm: number;
  maxWorkspaceRpm: number;
  idempotencyKey?: string;
}): Promise<{
  allowed: boolean;
  retryAfterMs?: number;
  reason?: string;
  reservationId?: string;
  wsReservationId?: string;
  windowMinute?: string;
}> {
  const now = new Date();
  const windowMinute = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
  const wsKey = `ws:${params.accountId}`;

  try {
    if (!isMockedPool()) {
      const orgIdemKey = params.idempotencyKey ? `${params.idempotencyKey}:org` : null;
      const wsIdemKey = params.idempotencyKey ? `${params.idempotencyKey}:ws` : null;

      const orgRes = await runServiceQuery<{
        reservation_id: string;
        request_count: number;
        reserved_tokens: number;
      }>(
        'worker',
        `SELECT reservation_id, request_count, reserved_tokens
         FROM public.reserve_ai_provider_quota($1, $2::timestamptz, $3, $4::uuid, $5)`,
        [params.orgQuotaKey, windowMinute, params.estimatedTokens, params.accountId, orgIdemKey]
      );
      const orgRow = orgRes.rows[0];
      if (orgRow && (orgRow.request_count > params.maxOrgRpm || orgRow.reserved_tokens > params.maxOrgTpm)) {
        await releasePersistentQuota(orgRow.reservation_id);
        const msLeft = 60_000 - (now.getTime() % 60_000);
        return { allowed: false, retryAfterMs: Math.max(200, msLeft), reason: 'org_quota_exceeded' };
      }

      const wsRes = await runServiceQuery<{ reservation_id: string; request_count: number }>(
        'worker',
        `SELECT reservation_id, request_count
         FROM public.reserve_ai_provider_quota($1, $2::timestamptz, $3, $4::uuid, $5)`,
        [wsKey, windowMinute, params.estimatedTokens, params.accountId, wsIdemKey]
      );
      const wsRow = wsRes.rows[0];
      if (wsRow && wsRow.request_count > params.maxWorkspaceRpm) {
        await releasePersistentQuota(wsRow.reservation_id);
        await releasePersistentQuota(orgRow?.reservation_id);
        const msLeft = 60_000 - (now.getTime() % 60_000);
        return { allowed: false, retryAfterMs: Math.max(200, msLeft), reason: 'workspace_fair_share_exceeded' };
      }
      return {
        allowed: true,
        reservationId: orgRow?.reservation_id,
        wsReservationId: wsRow?.reservation_id,
        windowMinute,
      };
    }
    // Check & reserve org-level RPM/TPM atomically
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

    // Check & reserve workspace fair-share RPM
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
    // Degrade gracefully when DB is unavailable (e.g. unit tests)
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
}): Promise<boolean> {
  const windowMinute =
    params.windowMinute ??
    new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
  const delta = params.actualTokens - params.estimatedTokens;
  const idempotencyKey = params.idempotencyKey ?? crypto.randomUUID();
  try {
    if (!isMockedPool()) {
      const res = await runServiceQuery<{ reconciled: boolean }>(
        'worker',
        `SELECT public.reconcile_ai_provider_quota($1, $2::timestamptz, $3, $4, $5, $6::uuid) AS reconciled`,
        [
          params.orgQuotaKey,
          windowMinute,
          params.actualTokens,
          delta,
          idempotencyKey,
          params.reservationId ?? null,
        ]
      );
      return Boolean(res.rows[0]?.reconciled);
    }
    await query(
      `UPDATE public.ai_provider_quota_windows
       SET actual_tokens = actual_tokens + $3,
           reserved_tokens = GREATEST(0, reserved_tokens + $4)
       WHERE quota_key = $1 AND window_minute = $2`,
      [params.orgQuotaKey, windowMinute, params.actualTokens, delta]
    );
    return true;
  } catch (err) {
    if (
      err instanceof Error &&
      (err as { code?: string }).code === '22023'
    ) {
      throw err;
    }
    // Non-fatal in offline unit tests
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

export async function executeManagedAiRequest<T>(
  params: ManagedAiRequestParams<T>
): Promise<T & { usage?: AiUsage | null }> {
  const maxRetries = params.maxRetries ?? 2;
  const est = params.estimatedTokens ?? 800;
  const orgKey = params.orgQuotaKey ?? `global:${params.provider}`;
  const maxOrgRpm = params.maxOrgRpm ?? (Number(process.env.AI_PROVIDER_MAX_RPM) || DEFAULT_ORG_RPM);
  const maxOrgTpm = params.maxOrgTpm ?? (Number(process.env.AI_PROVIDER_MAX_TPM) || DEFAULT_ORG_TPM);
  const maxWsRpm = params.maxWorkspaceRpm ?? (Number(process.env.AI_WORKSPACE_MAX_RPM) || DEFAULT_WORKSPACE_RPM);

  const stableKey = params.idempotencyKey ?? crypto.randomUUID();
  let reservation:
    | {
        allowed: boolean;
        retryAfterMs?: number;
        reason?: string;
        reservationId?: string;
        wsReservationId?: string;
        windowMinute?: string;
      }
    | undefined;

  if (params.accountId && !process.env.VITEST) {
    reservation = await tryReservePersistentQuota({
      accountId: params.accountId,
      orgQuotaKey: orgKey,
      estimatedTokens: est,
      maxOrgRpm,
      maxOrgTpm,
      maxWorkspaceRpm: maxWsRpm,
      idempotencyKey: stableKey,
    });
    if (!reservation.allowed && reservation.retryAfterMs && reservation.retryAfterMs <= 15_000) {
      await new Promise((r) => setTimeout(r, reservation!.retryAfterMs));
    }
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await params.fn();
      if (params.accountId && !process.env.VITEST && res.usage?.totalTokens) {
        await reconcileActualTokenUsage({
          orgQuotaKey: orgKey,
          estimatedTokens: est,
          actualTokens: res.usage.totalTokens,
          idempotencyKey: `${stableKey}:reconcile`,
          windowMinute: reservation?.windowMinute,
          reservationId: reservation?.reservationId,
        }).catch(() => {});
      } else if (params.accountId && !process.env.VITEST && reservation?.reservationId) {
        await releasePersistentQuota(reservation.reservationId);
        await releasePersistentQuota(reservation.wsReservationId);
      }
      return res;
    } catch (err) {
      lastErr = err;
      const isRateLimited = err instanceof AiError && err.code === 'rate_limited';
      if (!isRateLimited || attempt === maxRetries) {
        if (reservation?.reservationId) {
          await releasePersistentQuota(reservation.reservationId);
          await releasePersistentQuota(reservation.wsReservationId);
        }
        throw err;
      }
      const retryAfter = err instanceof AiError && err.retryAfterMs ? err.retryAfterMs : 0;
      const baseMs = Number(process.env.AI_PROVIDER_BASE_BACKOFF_MS) || 1500;
      const maxMs = Number(process.env.AI_PROVIDER_MAX_BACKOFF_MS) || 15000;
      const exp = Math.min(maxMs, baseMs * Math.pow(2, attempt));
      const jitter = Math.floor(Math.random() * 400);
      await new Promise((r) => setTimeout(r, Math.min(maxMs, Math.max(retryAfter, exp + jitter))));
    }
  }
  throw lastErr;
}
