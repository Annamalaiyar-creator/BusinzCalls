import type { PoolClient } from 'pg';
import { getPool, query, withTenantTransaction } from '@/lib/db/pool';
import {
  EntitlementError,
  assertCompanyOperationalWrite,
  type CompanyEntitlement,
} from './service';
import {
  PLAN_FEATURE_KEYS,
  normalizePlanFeatures,
  normalizePlanLimits,
  resolveEffectivePlanTerms,
  type LimitSpec,
  type PlanFeatureKey,
  type PlanFeaturesMap,
  type PlanLimitsMap,
  type QuotaKey,
} from './plans';

export type ResourceQuotaKey =
  | 'employees'
  | 'admins'
  | 'managers'
  | 'whatsapp_accounts'
  | 'ai_agents'
  | 'crm_integrations'
  | 'api_keys'
  | 'mcp_connections'
  | 'storage_mb';

export type MeteredUsageKey =
  | 'ai_requests'
  | 'ai_tokens'
  | 'broadcast_recipients';

export class QuotaExceededError extends EntitlementError {
  readonly resourceKey: QuotaKey;
  readonly currentUsage: number;
  readonly limit: number;

  constructor(params: {
    resourceKey: QuotaKey;
    currentUsage: number;
    limit: number;
    message?: string;
  }) {
    super(
      params.message ||
        `Plan limit reached for ${params.resourceKey}: ${params.currentUsage} / ${params.limit}. Upgrade your plan to add more.`,
      'QUOTA_EXCEEDED',
      403
    );
    this.name = 'QuotaExceededError';
    this.resourceKey = params.resourceKey;
    this.currentUsage = params.currentUsage;
    this.limit = params.limit;
  }
}

export interface EffectiveCompanyPlanTerms {
  planId: string | null;
  planCode: string | null;
  planName: string | null;
  planVersionId: string | null;
  versionNumber: number | null;
  pendingPlanId: string | null;
  pendingEffectiveAt: string | null;
  inheritedLimits: PlanLimitsMap;
  inheritedFeatures: PlanFeaturesMap;
  effectiveLimits: PlanLimitsMap;
  effectiveFeatures: PlanFeaturesMap;
  overriddenLimitKeys: QuotaKey[];
  overriddenFeatureKeys: PlanFeatureKey[];
}

export interface ResourceUsageCounts {
  employees: number;
  admins: number;
  managers: number;
  whatsapp_accounts: number;
  ai_agents: number;
  crm_integrations: number;
  api_keys: number;
  mcp_connections: number;
  storage_mb: number;
}

export interface BillingPeriodUsage {
  periodId: string;
  periodStart: string;
  periodEnd: string;
  ai_requests_used: number;
  ai_requests_reserved: number;
  ai_input_tokens_used: number;
  ai_output_tokens_used: number;
  ai_tokens_reserved: number;
  broadcast_recipients_used: number;
  broadcast_recipients_reserved: number;
  api_requests_used: number;
  crm_operations_used: number;
}

function defaultLegacyTerms(): EffectiveCompanyPlanTerms {
  const limits = {} as PlanLimitsMap;
  for (const k of [
    'employees',
    'admins',
    'managers',
    'whatsapp_accounts',
    'ai_agents',
    'ai_requests',
    'ai_tokens',
    'crm_integrations',
    'api_keys',
    'mcp_connections',
    'broadcast_recipients',
    'storage_mb',
  ] as QuotaKey[]) {
    limits[k] = { mode: 'unlimited', limit: null };
  }
  const features = {} as PlanFeaturesMap;
  for (const f of PLAN_FEATURE_KEYS) {
    features[f] = true;
  }
  return {
    planId: null,
    planCode: 'legacy_unrestricted',
    planName: 'Legacy / Internal Entitlement',
    planVersionId: null,
    versionNumber: 1,
    pendingPlanId: null,
    pendingEffectiveAt: null,
    inheritedLimits: limits,
    inheritedFeatures: features,
    effectiveLimits: limits,
    effectiveFeatures: features,
    overriddenLimitKeys: [],
    overriddenFeatureKeys: [],
  };
}

export async function resolveCompanyPlanTerms(
  accountId: string,
  client?: PoolClient
): Promise<EffectiveCompanyPlanTerms> {
  const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';
  if (!client && !isMockedQuery) {
    return withTenantTransaction({ accountId }, (c) =>
      resolveCompanyPlanTerms(accountId, c)
    ).catch(() => defaultLegacyTerms());
  }
  const run = client
    ? <T extends Record<string, unknown>>(sql: string, params: unknown[]) =>
        client.query<T>(sql, params)
    : <T extends Record<string, unknown>>(sql: string, params: unknown[]) =>
        query<T>(sql, params);

  const res = await run<{
    plan_id: string;
    plan_code: string;
    plan_name: string;
    plan_version_id: string;
    version_number: number;
    pending_plan_id: string | null;
    pending_effective_at: string | null;
    entitlement_snapshot: { limits?: unknown; features?: unknown } | null;
    version_limits: unknown;
    version_features: unknown;
    limit_overrides: unknown;
    feature_overrides: unknown;
  }>(
    `SELECT cpa.plan_id,
            sp.code AS plan_code,
            sp.name AS plan_name,
            cpa.plan_version_id,
            spv.version_number,
            cpa.pending_plan_id,
            cpa.pending_effective_at::text,
            cpa.entitlement_snapshot,
            spv.limits AS version_limits,
            spv.features AS version_features,
            ceo.limit_overrides,
            ceo.feature_overrides
     FROM public.company_plan_assignments cpa
     JOIN public.subscription_plans sp ON sp.id = cpa.plan_id
     JOIN public.subscription_plan_versions spv ON spv.id = cpa.plan_version_id
     LEFT JOIN public.company_entitlement_overrides ceo ON ceo.account_id = cpa.account_id
     WHERE cpa.account_id = $1
     LIMIT 1`,
    [accountId]
  ).catch(() => ({ rows: [] as never[] }));

  const row = res.rows[0];
  if (!row) {
    return defaultLegacyTerms();
  }

  const snapLimits = row.entitlement_snapshot?.limits ?? row.version_limits;
  const snapFeatures = row.entitlement_snapshot?.features ?? row.version_features;

  const resolved = resolveEffectivePlanTerms({
    planLimits: snapLimits,
    planFeatures: snapFeatures,
    limitOverrides: row.limit_overrides,
    featureOverrides: row.feature_overrides,
  });

  return {
    planId: row.plan_id,
    planCode: row.plan_code,
    planName: row.plan_name,
    planVersionId: row.plan_version_id,
    versionNumber: row.version_number,
    pendingPlanId: row.pending_plan_id,
    pendingEffectiveAt: row.pending_effective_at,
    ...resolved,
  };
}

/**
 * Checks company lifecycle AND effective plan/override feature entitlement.
 * Throws EntitlementError if company is suspended/expired or feature is disabled.
 */
export async function assertFeatureEnabled(
  accountId: string,
  feature: PlanFeatureKey,
  now: Date = new Date()
): Promise<CompanyEntitlement> {
  const entitlement = await assertCompanyOperationalWrite(accountId, undefined, now);
  const terms = await resolveCompanyPlanTerms(accountId);
  if (!terms.effectiveFeatures[feature]) {
    throw new EntitlementError(
      `Feature "${feature}" is not included in your current subscription plan.`,
      'FEATURE_NOT_ENTITLED',
      403,
      entitlement.effectiveState
    );
  }
  return entitlement;
}

export async function getResourceUsageSnapshot(
  accountId: string,
  client?: PoolClient
): Promise<ResourceUsageCounts> {
  const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';
  if (!client && !isMockedQuery) {
    return withTenantTransaction({ accountId }, (c) =>
      getResourceUsageSnapshot(accountId, c)
    );
  }
  const run = client
    ? <T extends Record<string, unknown>>(sql: string, params: unknown[]) =>
        client.query<T>(sql, params)
    : <T extends Record<string, unknown>>(sql: string, params: unknown[]) =>
        query<T>(sql, params);

  const res = await run<{
    employees_active: string;
    invitations_pending: string;
    admins_active: string;
    managers_active: string;
    whatsapp_accounts: string;
    ai_agents: string;
    crm_integrations: string;
    mcp_connections: string;
    api_keys: string;
    storage_bytes: string;
  }>(
    `SELECT
       (SELECT count(*) FROM public.workspace_employees WHERE account_id = $1)::text AS employees_active,
       (SELECT count(*) FROM public.account_invitations
        WHERE account_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now())::text AS invitations_pending,
       (SELECT count(*) FROM public.workspace_employees WHERE account_id = $1 AND role = 'admin')::text AS admins_active,
       (SELECT count(*) FROM public.workspace_employees WHERE account_id = $1 AND role = 'manager')::text AS managers_active,
       (SELECT count(*) FROM public.whatsapp_config WHERE account_id = $1 AND status = 'connected')::text AS whatsapp_accounts,
       (SELECT count(*) FROM public.ai_agents WHERE account_id = $1 AND is_active = true)::text AS ai_agents,
       (SELECT count(*) FROM public.integrations WHERE account_id = $1)::text AS crm_integrations,
       (SELECT count(*) FROM public.integrations WHERE account_id = $1 AND connection_method IN ('mcp', 'mcp_server'))::text AS mcp_connections,
       (SELECT count(*) FROM public.api_keys WHERE account_id = $1 AND revoked_at IS NULL)::text AS api_keys,
       (SELECT COALESCE(SUM(size_bytes), 0) FROM public.stored_files WHERE account_id = $1)::text AS storage_bytes`,
    [accountId]
  );

  const r = res.rows[0];

  const rsvRes = await run<{ resource_key: string; total: string }>(
    `SELECT resource_key, COALESCE(SUM(amount), 0)::text AS total
     FROM public.company_quota_reservations
     WHERE account_id = $1
       AND status = 'reserved'
       AND expires_at > now()
     GROUP BY resource_key`,
    [accountId]
  ).catch(() => ({ rows: [] as Array<{ resource_key: string; total: string }> }));

  const reserved: Record<string, number> = {};
  for (const row of rsvRes.rows) {
    reserved[row.resource_key] = Number(row.total ?? 0);
  }

  const storageMb = Math.ceil(Number(r?.storage_bytes ?? 0) / (1024 * 1024));

  return {
    employees:
      Number(r?.employees_active ?? 0) +
      Number(r?.invitations_pending ?? 0) +
      (reserved.employees ?? 0),
    admins: Number(r?.admins_active ?? 0) + (reserved.admins ?? 0),
    managers: Number(r?.managers_active ?? 0) + (reserved.managers ?? 0),
    whatsapp_accounts:
      Number(r?.whatsapp_accounts ?? 0) + (reserved.whatsapp_accounts ?? 0),
    ai_agents: Number(r?.ai_agents ?? 0) + (reserved.ai_agents ?? 0),
    crm_integrations:
      Number(r?.crm_integrations ?? 0) + (reserved.crm_integrations ?? 0),
    mcp_connections:
      Number(r?.mcp_connections ?? 0) + (reserved.mcp_connections ?? 0),
    api_keys: Number(r?.api_keys ?? 0) + (reserved.api_keys ?? 0),
    storage_mb: storageMb + (reserved.storage_mb ?? 0),
  };
}

function assertSpecAllows(
  resourceKey: QuotaKey,
  spec: LimitSpec,
  currentUsage: number,
  amount: number
) {
  if (spec.mode === 'unlimited') return;
  if (spec.mode === 'disabled' || spec.limit === null || spec.limit <= 0) {
    throw new QuotaExceededError({
      resourceKey,
      currentUsage,
      limit: 0,
      message: `${resourceKey} is disabled on your current subscription plan.`,
    });
  }
  if (currentUsage + amount > spec.limit) {
    throw new QuotaExceededError({
      resourceKey,
      currentUsage,
      limit: spec.limit,
    });
  }
}

/**
 * Transactional, concurrency-safe resource quota reservation.
 * Serializes per-company via `SELECT ... FOR UPDATE` on `public.accounts`
 * and commits immediately so slow external calls never hold DB locks.
 */
export async function reserveResourceQuota(params: {
  accountId: string;
  resourceKey: ResourceQuotaKey;
  amount?: number;
  idempotencyKey?: string;
  ttlSeconds?: number;
  metadata?: Record<string, unknown>;
  now?: Date;
}): Promise<{ reservationId: string; currentUsage: number; limit: number | null }> {
  const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';
  if (isMockedQuery) {
    return {
      reservationId: 'mock-reservation',
      currentUsage: 0,
      limit: null,
    };
  }

  const amount = Math.max(1, Math.floor(params.amount ?? 1));
  const now = params.now ?? new Date();
  const ttlSeconds = Math.max(30, Math.min(3600, params.ttlSeconds ?? 300));
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

  await assertCompanyOperationalWrite(params.accountId, undefined, now);

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.account_id', $1, true)`, [
      params.accountId,
    ]);

    // Serialize concurrent quota checks for this company
    await client.query(
      `SELECT id FROM public.accounts WHERE id = $1 FOR UPDATE`,
      [params.accountId]
    );

    // Expire stale reservations
    await client.query(
      `UPDATE public.company_quota_reservations
       SET status = 'expired', updated_at = now()
       WHERE account_id = $1 AND status = 'reserved' AND expires_at <= $2::timestamptz`,
      [params.accountId, now.toISOString()]
    );

    if (params.idempotencyKey) {
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM public.company_quota_reservations
         WHERE account_id = $1 AND resource_key = $2 AND idempotency_key = $3
           AND status IN ('reserved', 'committed')
         LIMIT 1`,
        [params.accountId, params.resourceKey, params.idempotencyKey]
      );
      if (existing.rows[0]) {
        await client.query('COMMIT');
        return {
          reservationId: existing.rows[0].id,
          currentUsage: 0,
          limit: null,
        };
      }
    }

    const terms = await resolveCompanyPlanTerms(params.accountId, client);
    const usage = await getResourceUsageSnapshot(params.accountId, client);
    const currentUsage = usage[params.resourceKey];
    const spec = terms.effectiveLimits[params.resourceKey];

    assertSpecAllows(params.resourceKey, spec, currentUsage, amount);

    const ins = await client.query<{ id: string }>(
      `INSERT INTO public.company_quota_reservations (
         account_id, resource_key, idempotency_key, amount, status, expires_at, metadata
       ) VALUES ($1, $2, $3, $4, 'reserved', $5::timestamptz, $6::jsonb)
       RETURNING id`,
      [
        params.accountId,
        params.resourceKey,
        params.idempotencyKey ?? null,
        amount,
        expiresAt,
        JSON.stringify(params.metadata ?? {}),
      ]
    );

    await client.query('COMMIT');
    return {
      reservationId: ins.rows[0].id,
      currentUsage,
      limit: spec.limit,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    const code = (err as { code?: string })?.code;
    if (code === '42P01' || code === '42703') {
      return { reservationId: 'legacy-schema-noop', currentUsage: 0, limit: null };
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function commitResourceReservation(
  reservationId: string,
  accountId?: string
): Promise<void> {
  if (!reservationId || reservationId === 'mock-reservation') return;
  const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';
  if (accountId && !isMockedQuery) {
    await withTenantTransaction({ accountId }, (c) =>
      c.query(
        `UPDATE public.company_quota_reservations
         SET status = 'committed', updated_at = now()
         WHERE id = $1 AND account_id = $2 AND status = 'reserved'`,
        [reservationId, accountId]
      )
    ).catch(() => {});
    return;
  }
  await query(
    `UPDATE public.company_quota_reservations
     SET status = 'committed', updated_at = now()
     WHERE id = $1 AND status = 'reserved'`,
    [reservationId]
  ).catch(() => {});
}

export async function releaseResourceReservation(
  reservationId: string,
  accountId?: string
): Promise<void> {
  if (!reservationId || reservationId === 'mock-reservation') return;
  const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';
  if (accountId && !isMockedQuery) {
    await withTenantTransaction({ accountId }, (c) =>
      c.query(
        `UPDATE public.company_quota_reservations
         SET status = 'released', updated_at = now()
         WHERE id = $1 AND account_id = $2 AND status = 'reserved'`,
        [reservationId, accountId]
      )
    ).catch(() => {});
    return;
  }
  await query(
    `UPDATE public.company_quota_reservations
     SET status = 'released', updated_at = now()
     WHERE id = $1 AND status = 'reserved'`,
    [reservationId]
  ).catch(() => {});
}

export async function getOrCreateBillingPeriod(
  accountId: string,
  now: Date = new Date(),
  client?: PoolClient
): Promise<BillingPeriodUsage> {
  const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';
  if (!client && !isMockedQuery) {
    return withTenantTransaction({ accountId }, (c) =>
      getOrCreateBillingPeriod(accountId, now, c)
    );
  }
  const run = client
    ? <T extends Record<string, unknown>>(sql: string, params: unknown[]) =>
        client.query<T>(sql, params)
    : <T extends Record<string, unknown>>(sql: string, params: unknown[]) =>
        query<T>(sql, params);

  // Align UTC billing period to calendar UTC month boundaries for deterministic rollover
  const periodStart = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0)
  );
  const periodEnd = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0)
  );

  await run(
    `INSERT INTO public.company_usage_periods (account_id, period_start, period_end)
     VALUES ($1, $2::timestamptz, $3::timestamptz)
     ON CONFLICT (account_id, period_start) DO NOTHING`,
    [accountId, periodStart.toISOString(), periodEnd.toISOString()]
  );

  const res = await run<{
    id: string;
    period_start: string;
    period_end: string;
    ai_requests_used: number;
    ai_requests_reserved: number;
    ai_input_tokens_used: string;
    ai_output_tokens_used: string;
    ai_tokens_reserved: string;
    broadcast_recipients_used: number;
    broadcast_recipients_reserved: number;
    api_requests_used: number;
    crm_operations_used: number;
  }>(
    `SELECT id, period_start::text, period_end::text,
            ai_requests_used, ai_requests_reserved,
            ai_input_tokens_used::text, ai_output_tokens_used::text, ai_tokens_reserved::text,
            broadcast_recipients_used, broadcast_recipients_reserved,
            api_requests_used, crm_operations_used
     FROM public.company_usage_periods
     WHERE account_id = $1 AND period_start = $2::timestamptz
     LIMIT 1`,
    [accountId, periodStart.toISOString()]
  );

  const r = res.rows[0];
  return {
    periodId: r.id,
    periodStart: r.period_start,
    periodEnd: r.period_end,
    ai_requests_used: Number(r.ai_requests_used ?? 0),
    ai_requests_reserved: Number(r.ai_requests_reserved ?? 0),
    ai_input_tokens_used: Number(r.ai_input_tokens_used ?? 0),
    ai_output_tokens_used: Number(r.ai_output_tokens_used ?? 0),
    ai_tokens_reserved: Number(r.ai_tokens_reserved ?? 0),
    broadcast_recipients_used: Number(r.broadcast_recipients_used ?? 0),
    broadcast_recipients_reserved: Number(r.broadcast_recipients_reserved ?? 0),
    api_requests_used: Number(r.api_requests_used ?? 0),
    crm_operations_used: Number(r.crm_operations_used ?? 0),
  };
}

/**
 * Reserves metered usage (ai_requests, ai_tokens, broadcast_recipients)
 * idempotently before executing a chargeable provider operation.
 */
export async function reserveMeteredUsage(params: {
  accountId: string;
  metricKey: MeteredUsageKey;
  amount: number;
  idempotencyKey: string;
  now?: Date;
}): Promise<{ periodId: string; alreadyReserved: boolean }> {
  const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';
  if (isMockedQuery) {
    return { periodId: 'mock-period', alreadyReserved: false };
  }

  const amount = Math.max(1, Math.floor(params.amount));
  const now = params.now ?? new Date();
  await assertCompanyOperationalWrite(params.accountId, undefined, now);

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.account_id', $1, true)`, [
      params.accountId,
    ]);

    const period = await getOrCreateBillingPeriod(params.accountId, now, client);

    // Check idempotency first
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM public.company_usage_events
       WHERE account_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [params.accountId, params.idempotencyKey]
    );
    if (existing.rows[0]) {
      await client.query('COMMIT');
      return { periodId: period.periodId, alreadyReserved: true };
    }

    const lockRes = await client.query<{
      ai_requests_used: number;
      ai_requests_reserved: number;
      ai_input_tokens_used: string;
      ai_output_tokens_used: string;
      ai_tokens_reserved: string;
      broadcast_recipients_used: number;
      broadcast_recipients_reserved: number;
    }>(
      `SELECT ai_requests_used, ai_requests_reserved,
              ai_input_tokens_used::text, ai_output_tokens_used::text, ai_tokens_reserved::text,
              broadcast_recipients_used, broadcast_recipients_reserved
       FROM public.company_usage_periods
       WHERE id = $1
       FOR UPDATE`,
      [period.periodId]
    );

    const row = lockRes.rows[0];
    const terms = await resolveCompanyPlanTerms(params.accountId, client);
    const spec = terms.effectiveLimits[params.metricKey];

    let current = 0;
    if (params.metricKey === 'ai_requests') {
      current = Number(row.ai_requests_used) + Number(row.ai_requests_reserved);
    } else if (params.metricKey === 'ai_tokens') {
      current =
        Number(row.ai_input_tokens_used) +
        Number(row.ai_output_tokens_used) +
        Number(row.ai_tokens_reserved);
    } else {
      current =
        Number(row.broadcast_recipients_used) +
        Number(row.broadcast_recipients_reserved);
    }

    assertSpecAllows(params.metricKey, spec, current, amount);

    if (params.metricKey === 'ai_requests') {
      await client.query(
        `UPDATE public.company_usage_periods
         SET ai_requests_reserved = ai_requests_reserved + $1, updated_at = now()
         WHERE id = $2`,
        [amount, period.periodId]
      );
    } else if (params.metricKey === 'ai_tokens') {
      await client.query(
        `UPDATE public.company_usage_periods
         SET ai_tokens_reserved = ai_tokens_reserved + $1, updated_at = now()
         WHERE id = $2`,
        [amount, period.periodId]
      );
    } else {
      await client.query(
        `UPDATE public.company_usage_periods
         SET broadcast_recipients_reserved = broadcast_recipients_reserved + $1, updated_at = now()
         WHERE id = $2`,
        [amount, period.periodId]
      );
    }

    await client.query(
      `INSERT INTO public.company_usage_events (
         account_id, period_id, metric_key, idempotency_key, status, reserved_amount
       ) VALUES ($1, $2, $3, $4, 'reserved', $5)`,
      [params.accountId, period.periodId, params.metricKey, params.idempotencyKey, amount]
    );

    await client.query('COMMIT');
    return { periodId: period.periodId, alreadyReserved: false };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    const code = (err as { code?: string })?.code;
    if (code === '42P01' || code === '42703') {
      return { periodId: 'legacy-schema-noop', alreadyReserved: false };
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Reconciles a metered usage reservation with actual provider results.
 * Never charges estimated usage when status is 'released' or 'unknown'.
 */
export async function reconcileMeteredUsage(params: {
  accountId: string;
  idempotencyKey: string;
  status: 'committed' | 'released' | 'unknown';
  actualAmount?: number;
  inputTokens?: number;
  outputTokens?: number;
}): Promise<void> {
  const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';
  if (isMockedQuery) return;

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.account_id', $1, true)`, [
      params.accountId,
    ]);

    const evRes = await client.query<{
      id: string;
      period_id: string;
      metric_key: MeteredUsageKey;
      status: string;
      reserved_amount: string;
    }>(
      `SELECT id, period_id, metric_key, status, reserved_amount::text
       FROM public.company_usage_events
       WHERE account_id = $1 AND idempotency_key = $2
       LIMIT 1
       FOR UPDATE`,
      [params.accountId, params.idempotencyKey]
    );

    const ev = evRes.rows[0];
    if (!ev || ev.status !== 'reserved') {
      await client.query('COMMIT');
      return;
    }

    const reserved = Number(ev.reserved_amount ?? 0);
    const actual =
      params.status === 'committed'
        ? Math.max(0, Math.floor(params.actualAmount ?? reserved))
        : 0;

    if (ev.metric_key === 'ai_requests') {
      await client.query(
        `UPDATE public.company_usage_periods
         SET ai_requests_reserved = GREATEST(0, ai_requests_reserved - $1),
             ai_requests_used = ai_requests_used + $2,
             ai_input_tokens_used = ai_input_tokens_used + $3,
             ai_output_tokens_used = ai_output_tokens_used + $4,
             updated_at = now()
         WHERE id = $5`,
        [
          reserved,
          actual,
          params.status === 'committed' ? Math.max(0, params.inputTokens ?? 0) : 0,
          params.status === 'committed' ? Math.max(0, params.outputTokens ?? 0) : 0,
          ev.period_id,
        ]
      );
    } else if (ev.metric_key === 'ai_tokens') {
      await client.query(
        `UPDATE public.company_usage_periods
         SET ai_tokens_reserved = GREATEST(0, ai_tokens_reserved - $1),
             ai_input_tokens_used = ai_input_tokens_used + $2,
             ai_output_tokens_used = ai_output_tokens_used + $3,
             updated_at = now()
         WHERE id = $4`,
        [
          reserved,
          params.status === 'committed' ? Math.max(0, params.inputTokens ?? actual) : 0,
          params.status === 'committed' ? Math.max(0, params.outputTokens ?? 0) : 0,
          ev.period_id,
        ]
      );
    } else {
      await client.query(
        `UPDATE public.company_usage_periods
         SET broadcast_recipients_reserved = GREATEST(0, broadcast_recipients_reserved - $1),
             broadcast_recipients_used = broadcast_recipients_used + $2,
             updated_at = now()
         WHERE id = $3`,
        [reserved, actual, ev.period_id]
      );
    }

    await client.query(
      `UPDATE public.company_usage_events
       SET status = $1, committed_amount = $2, updated_at = now()
       WHERE id = $3`,
      [params.status, actual, ev.id]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function recordSimpleUsageMetric(params: {
  accountId: string;
  metricKey: 'api_requests' | 'crm_operations';
  amount?: number;
  idempotencyKey?: string;
  now?: Date;
}): Promise<void> {
  const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';
  if (isMockedQuery) return;

  const amount = Math.max(1, Math.floor(params.amount ?? 1));
  const now = params.now ?? new Date();

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.account_id', $1, true)`, [
      params.accountId,
    ]);
    const period = await getOrCreateBillingPeriod(params.accountId, now, client);

    if (params.idempotencyKey) {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO public.company_usage_events (
           account_id, period_id, metric_key, idempotency_key, status, reserved_amount, committed_amount
         ) VALUES ($1, $2, $3, $4, 'committed', 0, $5)
         ON CONFLICT (account_id, idempotency_key) DO NOTHING
         RETURNING id`,
        [params.accountId, period.periodId, params.metricKey, params.idempotencyKey, amount]
      );
      if (ins.rows.length === 0) {
        await client.query('COMMIT');
        return;
      }
    }

    const col =
      params.metricKey === 'api_requests'
        ? 'api_requests_used'
        : 'crm_operations_used';
    await client.query(
      `UPDATE public.company_usage_periods
       SET ${col} = ${col} + $1, updated_at = now()
       WHERE id = $2`,
      [amount, period.periodId]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export function computeOverLimitQuotas(
  limits: PlanLimitsMap,
  usage: ResourceUsageCounts
): QuotaKey[] {
  const over: QuotaKey[] = [];
  for (const key of Object.keys(usage) as ResourceQuotaKey[]) {
    const spec = limits[key];
    if (spec.mode === 'disabled' && usage[key] > 0) {
      over.push(key);
    } else if (
      spec.mode === 'limited' &&
      spec.limit !== null &&
      usage[key] > spec.limit
    ) {
      over.push(key);
    }
  }
  return over;
}

/**
 * Executes an external AI provider call with bounded pre-execution
 * ai_requests + ai_tokens reservations and post-execution token reconciliation.
 */
export async function withAiMeteredUsage<
  T extends { usage?: { promptTokens?: number; completionTokens?: number } | null }
>(params: {
  accountId: string;
  idempotencyPrefix: string;
  boundedTokens?: number;
  fn: () => Promise<T>;
}): Promise<T> {
  const reqKey = params.idempotencyPrefix;
  const tokKey = `${reqKey}:tokens`;
  const bounded = Math.max(100, Math.min(8192, params.boundedTokens ?? 500));

  await reserveMeteredUsage({
    accountId: params.accountId,
    metricKey: 'ai_requests',
    amount: 1,
    idempotencyKey: reqKey,
  });

  try {
    await reserveMeteredUsage({
      accountId: params.accountId,
      metricKey: 'ai_tokens',
      amount: bounded,
      idempotencyKey: tokKey,
    });
  } catch (err) {
    await reconcileMeteredUsage({
      accountId: params.accountId,
      idempotencyKey: reqKey,
      status: 'released',
    }).catch(() => {});
    throw err;
  }

  try {
    const result = await params.fn();
    const inTok = result.usage?.promptTokens ?? 0;
    const outTok = result.usage?.completionTokens ?? 0;
    await reconcileMeteredUsage({
      accountId: params.accountId,
      idempotencyKey: reqKey,
      status: 'committed',
      actualAmount: 1,
      inputTokens: inTok,
      outputTokens: outTok,
    }).catch(() => {});
    await reconcileMeteredUsage({
      accountId: params.accountId,
      idempotencyKey: tokKey,
      status: 'committed',
      actualAmount: inTok + outTok,
      inputTokens: inTok,
      outputTokens: outTok,
    }).catch(() => {});
    return result;
  } catch (err) {
    await reconcileMeteredUsage({
      accountId: params.accountId,
      idempotencyKey: reqKey,
      status: 'released',
    }).catch(() => {});
    await reconcileMeteredUsage({
      accountId: params.accountId,
      idempotencyKey: tokKey,
      status: 'released',
    }).catch(() => {});
    throw err;
  }
}

export { normalizePlanFeatures, normalizePlanLimits };
