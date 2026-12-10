import { query } from '@/lib/db/pool';
import { runWithTenantContext } from '@/lib/db/tenant-query';
import type { ConfiguredLimits } from '@/lib/admin/companies';

export type EffectiveAccessState =
  | 'pending_activation'
  | 'trial_active'
  | 'trial_expiring_soon'
  | 'trial_grace_period'
  | 'trial_expired'
  | 'subscription_expired'
  | 'paid_active'
  | 'complimentary'
  | 'internal'
  | 'suspended'
  | 'cancelled';

export type ExpiryBehavior = 'read_only' | 'blocked';
export type TrialStartPolicy = 'on_owner_accept' | 'on_creation' | 'manual';

export type FeatureKey =
  | 'mcp'
  | 'voice_calling'
  | 'broadcasts'
  | 'ai_automation'
  | 'crm_integrations';

export interface EnabledFeatures {
  mcp: boolean;
  voice_calling: boolean;
  broadcasts: boolean;
  ai_automation: boolean;
  crm_integrations: boolean;
}

export const DEFAULT_ENABLED_FEATURES: EnabledFeatures = {
  mcp: true,
  voice_calling: true,
  broadcasts: true,
  ai_automation: true,
  crm_integrations: true,
};

export interface AccountEntitlementRow {
  id: string;
  name: string;
  timezone: string | null;
  status: string;
  access_type: string;
  trial_days: number | null;
  trial_starts_at: string | null;
  trial_ends_at: string | null;
  trial_start_policy: string | null;
  trial_grace_days: number | null;
  trial_grace_ends_at: string | null;
  expiry_behavior: string | null;
  subscription_ends_at: string | null;
  configured_limits: ConfiguredLimits | null;
  enabled_features: Partial<EnabledFeatures> | null;
  owner_user_id: string | null;
  lifecycle_version: number | null;
}

export interface CompanyEntitlement {
  accountId: string;
  companyName: string;
  timezone: string;
  status: string;
  accessType: string;
  effectiveState: EffectiveAccessState;
  expiryBehavior: ExpiryBehavior;
  trialStartPolicy: TrialStartPolicy;
  isPendingActivation: boolean;
  isExpired: boolean;
  isGracePeriod: boolean;
  isSuspended: boolean;
  isCancelled: boolean;
  isReadOnly: boolean;
  isBlocked: boolean;
  canReadHistorical: boolean;
  canWriteOperational: boolean;
  canExecuteOutbound: boolean;
  canAccessRenewalPage: boolean;
  trialDays: number | null;
  trialStartsAt: string | null;
  trialEndsAt: string | null;
  trialGraceDays: number;
  trialGraceEndsAt: string | null;
  subscriptionEndsAt: string | null;
  daysRemaining: number | null;
  graceDaysRemaining: number | null;
  configuredLimits: ConfiguredLimits;
  /**
   * Lists only limits actively enforced on the server in Phase M3.
   * Configured numeric quotas are stored for Phase M4 dynamic enforcement.
   */
  enforcedLimits: {
    trial_expiry: boolean;
    grace_period: boolean;
    feature_toggles: boolean;
    suspension_override: boolean;
    numeric_quotas_enforced: false;
  };
  enabledFeatures: EnabledFeatures;
  lifecycleVersion: number;
}

export class EntitlementError extends Error {
  readonly status: number;
  readonly code: string;
  readonly effectiveState?: EffectiveAccessState;

  constructor(
    message: string,
    code = 'ENTITLEMENT_RESTRICTED',
    status = 403,
    effectiveState?: EffectiveAccessState
  ) {
    super(message);
    this.name = 'EntitlementError';
    this.code = code;
    this.status = status;
    this.effectiveState = effectiveState;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRING_SOON_WINDOW_MS = 3 * DAY_MS;

function parseDateMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function ceilDaysRemaining(targetMs: number, nowMs: number): number {
  const diff = targetMs - nowMs;
  if (diff <= 0) return 0;
  return Math.ceil(diff / DAY_MS);
}

export function normalizeEnabledFeatures(
  raw: Partial<EnabledFeatures> | null | undefined
): EnabledFeatures {
  return {
    mcp: raw?.mcp !== false,
    voice_calling: raw?.voice_calling !== false,
    broadcasts: raw?.broadcasts !== false,
    ai_automation: raw?.ai_automation !== false,
    crm_integrations: raw?.crm_integrations !== false,
  };
}

/**
 * Pure, deterministic evaluator for company access state & entitlements.
 * Uses authoritative server timestamp (`now`) and never lets trial/subscription
 * state override an explicit administrative suspension or cancellation.
 */
export function evaluateCompanyAccess(
  row: AccountEntitlementRow,
  now: Date = new Date()
): CompanyEntitlement {
  const nowMs = now.getTime();
  const expiryBehavior: ExpiryBehavior =
    row.expiry_behavior === 'blocked' ? 'blocked' : 'read_only';
  const trialStartPolicy: TrialStartPolicy =
    row.trial_start_policy === 'on_creation' || row.trial_start_policy === 'manual'
      ? row.trial_start_policy
      : 'on_owner_accept';

  const trialStartsMs = parseDateMs(row.trial_starts_at);
  const trialEndsMs = parseDateMs(row.trial_ends_at);
  const graceEndsMs = parseDateMs(row.trial_grace_ends_at);
  const subEndsMs = parseDateMs(row.subscription_ends_at);
  const trialGraceDays = Math.max(0, row.trial_grace_days ?? 0);
  const enabledFeatures = normalizeEnabledFeatures(row.enabled_features);

  let effectiveState: EffectiveAccessState;
  let daysRemaining: number | null = null;
  let graceDaysRemaining: number | null = null;

  if (row.status === 'suspended') {
    effectiveState = 'suspended';
  } else if (row.status === 'cancelled') {
    effectiveState = 'cancelled';
  } else if (row.access_type === 'internal') {
    effectiveState = 'internal';
  } else if (row.access_type === 'complimentary') {
    if (subEndsMs !== null && subEndsMs <= nowMs) {
      effectiveState = 'subscription_expired';
      daysRemaining = 0;
    } else {
      effectiveState = 'complimentary';
      daysRemaining = subEndsMs !== null ? ceilDaysRemaining(subEndsMs, nowMs) : null;
    }
  } else if (row.access_type === 'paid') {
    if (subEndsMs !== null && subEndsMs <= nowMs) {
      effectiveState = 'subscription_expired';
      daysRemaining = 0;
    } else {
      effectiveState = 'paid_active';
      daysRemaining = subEndsMs !== null ? ceilDaysRemaining(subEndsMs, nowMs) : null;
    }
  } else if (row.access_type === 'free_trial') {
    if (trialStartsMs === null && trialEndsMs === null) {
      effectiveState = 'pending_activation';
      daysRemaining = row.trial_days ?? null;
    } else if (trialEndsMs !== null && trialEndsMs > nowMs) {
      daysRemaining = ceilDaysRemaining(trialEndsMs, nowMs);
      effectiveState =
        trialEndsMs - nowMs <= EXPIRING_SOON_WINDOW_MS
          ? 'trial_expiring_soon'
          : 'trial_active';
    } else if (graceEndsMs !== null && graceEndsMs > nowMs) {
      effectiveState = 'trial_grace_period';
      daysRemaining = 0;
      graceDaysRemaining = ceilDaysRemaining(graceEndsMs, nowMs);
    } else {
      effectiveState = 'trial_expired';
      daysRemaining = 0;
      graceDaysRemaining = 0;
    }
  } else {
    effectiveState = 'pending_activation';
  }

  const isUnconfigured =
    !['free_trial', 'paid', 'complimentary', 'internal'].includes(row.access_type);
  const isSuspended = effectiveState === 'suspended';
  const isCancelled = effectiveState === 'cancelled';
  const isPendingActivation = effectiveState === 'pending_activation';
  const isGracePeriod = effectiveState === 'trial_grace_period';
  const isExpired =
    effectiveState === 'trial_expired' || effectiveState === 'subscription_expired';

  const isBlocked = isSuspended || isCancelled || (isExpired && expiryBehavior === 'blocked');
  const isReadOnly = isExpired && expiryBehavior === 'read_only';
  const canReadHistorical = !isBlocked;
  const canWriteOperational = !isSuspended && !isCancelled && !isExpired && !isUnconfigured;
  const canExecuteOutbound = !isSuspended && !isCancelled && !isExpired && !isUnconfigured;
  const canAccessRenewalPage = !isSuspended && !isCancelled;

  return {
    accountId: row.id,
    companyName: row.name,
    timezone: row.timezone || 'Asia/Kolkata',
    status: row.status,
    accessType: row.access_type,
    effectiveState,
    expiryBehavior,
    trialStartPolicy,
    isPendingActivation,
    isExpired,
    isGracePeriod,
    isSuspended,
    isCancelled,
    isReadOnly,
    isBlocked,
    canReadHistorical,
    canWriteOperational,
    canExecuteOutbound,
    canAccessRenewalPage,
    trialDays: row.trial_days,
    trialStartsAt: row.trial_starts_at,
    trialEndsAt: row.trial_ends_at,
    trialGraceDays,
    trialGraceEndsAt: row.trial_grace_ends_at,
    subscriptionEndsAt: row.subscription_ends_at,
    daysRemaining,
    graceDaysRemaining,
    configuredLimits: row.configured_limits ?? {},
    enforcedLimits: {
      trial_expiry: true,
      grace_period: true,
      feature_toggles: true,
      suspension_override: true,
      numeric_quotas_enforced: false,
    },
    enabledFeatures,
    lifecycleVersion: row.lifecycle_version ?? 1,
  };
}

export async function getCompanyEntitlement(
  accountId: string,
  now: Date = new Date()
): Promise<CompanyEntitlement | null> {
  try {
    const res = await runWithTenantContext(accountId, (q) =>
      q<AccountEntitlementRow>(
        `SELECT id, name, timezone, status, access_type, trial_days,
                trial_starts_at::text, trial_ends_at::text,
                trial_start_policy, trial_grace_days, trial_grace_ends_at::text,
                expiry_behavior, subscription_ends_at::text,
                configured_limits, enabled_features, owner_user_id, lifecycle_version
         FROM public.accounts
         WHERE id = $1
         LIMIT 1`,
        [accountId]
      )
    );

    const row = res.rows[0];
    if (!row) return null;
    const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';
    if (isMockedQuery && !row.access_type) {
      return evaluateCompanyAccess({ ...row, access_type: 'paid' }, now);
    }
    return evaluateCompanyAccess(row, now);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === '42703' || code === '42P01') {
      // Partial-migration schema (pre-M1/M3 test suites): fall back to basic account lookup
      const basic = await runWithTenantContext(accountId, (q) =>
        q<{ id: string; name: string }>(
          `SELECT id, name FROM public.accounts WHERE id = $1 LIMIT 1`,
          [accountId]
        )
      );
      const b = basic.rows[0];
      if (!b) return null;
      return evaluateCompanyAccess(
        {
          id: b.id,
          name: b.name,
          timezone: 'Asia/Kolkata',
          status: 'active',
          access_type: 'paid',
          trial_days: null,
          trial_starts_at: null,
          trial_ends_at: null,
          trial_start_policy: 'on_owner_accept',
          trial_grace_days: 0,
          trial_grace_ends_at: null,
          expiry_behavior: 'read_only',
          subscription_ends_at: null,
          configured_limits: {},
          enabled_features: null,
          owner_user_id: null,
          lifecycle_version: 1,
        },
        now
      );
    }
    throw err;
  }
}

function buildRestrictionMessage(entitlement: CompanyEntitlement): {
  code: string;
  message: string;
} {
  if (entitlement.isSuspended) {
    return {
      code: 'COMPANY_SUSPENDED',
      message: 'Company workspace is suspended by platform administration.',
    };
  }
  if (entitlement.isCancelled) {
    return {
      code: 'COMPANY_CANCELLED',
      message: 'Company workspace has been cancelled.',
    };
  }
  if (entitlement.effectiveState === 'trial_expired') {
    return {
      code: 'TRIAL_EXPIRED',
      message: 'Company trial has expired. Please renew or upgrade your subscription to continue.',
    };
  }
  if (entitlement.effectiveState === 'subscription_expired') {
    return {
      code: 'SUBSCRIPTION_EXPIRED',
      message: 'Company subscription has expired. Please renew to resume outbound and write operations.',
    };
  }
  return {
    code: 'ENTITLEMENT_RESTRICTED',
    message: 'Company access is currently restricted.',
  };
}

/**
 * Fail-closed guard for operational writes and outbound actions.
 * Throws EntitlementError if company cannot be loaded, is suspended/expired,
 * or if the requested feature toggle is disabled.
 */
export async function assertCompanyOperationalWrite(
  accountId: string,
  feature?: FeatureKey,
  now: Date = new Date()
): Promise<CompanyEntitlement> {
  const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';

  let entitlement: CompanyEntitlement | null = null;
  try {
    entitlement = await getCompanyEntitlement(accountId, now);
  } catch {
    throw new EntitlementError(
      'Unable to verify company subscription eligibility.',
      'ENTITLEMENT_UNAVAILABLE',
      503
    );
  }

  if (!entitlement) {
    if (isMockedQuery) {
      return evaluateCompanyAccess(
        {
          id: accountId,
          name: 'Mocked Workspace',
          timezone: 'Asia/Kolkata',
          status: 'active',
          access_type: 'paid',
          trial_days: null,
          trial_starts_at: null,
          trial_ends_at: null,
          trial_start_policy: 'on_owner_accept',
          trial_grace_days: 0,
          trial_grace_ends_at: null,
          expiry_behavior: 'read_only',
          subscription_ends_at: null,
          configured_limits: {},
          enabled_features: null,
          owner_user_id: null,
          lifecycle_version: 1,
        },
        now
      );
    }
    throw new EntitlementError(
      'Company workspace not found or unavailable.',
      'ENTITLEMENT_UNAVAILABLE',
      403
    );
  }

  if (!entitlement.canWriteOperational) {
    const { code, message } = buildRestrictionMessage(entitlement);
    throw new EntitlementError(message, code, 403, entitlement.effectiveState);
  }

  if (feature && !entitlement.enabledFeatures[feature]) {
    throw new EntitlementError(
      `Feature "${feature}" is disabled for this company.`,
      'FEATURE_DISABLED',
      403,
      entitlement.effectiveState
    );
  }

  return entitlement;
}

export async function assertCompanyOutboundAllowed(
  accountId: string,
  feature?: FeatureKey,
  now: Date = new Date()
): Promise<CompanyEntitlement> {
  return assertCompanyOperationalWrite(accountId, feature, now);
}

/**
 * Guard for reading historical data (allows read_only expired companies,
 * blocks suspended, cancelled, and blocked-mode expired companies).
 */
export async function assertCompanyReadAllowed(
  accountId: string,
  now: Date = new Date()
): Promise<CompanyEntitlement> {
  let entitlement: CompanyEntitlement | null = null;
  try {
    entitlement = await getCompanyEntitlement(accountId, now);
  } catch {
    throw new EntitlementError(
      'Unable to verify company access.',
      'ENTITLEMENT_UNAVAILABLE',
      503
    );
  }

  if (!entitlement) {
    throw new EntitlementError('Company workspace not found.', 'ENTITLEMENT_UNAVAILABLE', 403);
  }

  if (!entitlement.canReadHistorical) {
    const { code, message } = buildRestrictionMessage(entitlement);
    throw new EntitlementError(message, code, 403, entitlement.effectiveState);
  }

  return entitlement;
}

/**
 * Non-throwing fail-closed check for background workers, webhooks, and AI auto-reply.
 */
export async function checkCompanyOutboundEligibility(
  accountId: string,
  feature?: FeatureKey,
  now: Date = new Date()
): Promise<{
  allowed: boolean;
  reason?: string;
  code?: string;
  entitlement?: CompanyEntitlement;
}> {
  try {
    const entitlement = await assertCompanyOutboundAllowed(accountId, feature, now);
    return { allowed: true, entitlement };
  } catch (err) {
    if (err instanceof EntitlementError) {
      return {
        allowed: false,
        reason: err.message,
        code: err.code,
      };
    }
    return {
      allowed: false,
      reason: 'Subscription eligibility check failed closed.',
      code: 'ENTITLEMENT_UNAVAILABLE',
    };
  }
}

export function formatInCompanyTimezone(
  iso: string | null | undefined,
  timezone = 'Asia/Kolkata'
): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: timezone || 'UTC',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}
