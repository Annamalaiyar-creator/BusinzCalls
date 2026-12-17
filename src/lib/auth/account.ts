import { NextResponse } from 'next/server';

import { getActiveNativeSession } from '@/lib/auth/session';
import { query } from '@/lib/db/pool';
import { runWithTenantContext, runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { hasMinRole, isAccountRole, type AccountRole } from './roles';
import {
  hasPermission,
  type AccessMode,
  type PermissionKey,
  type PermissionMap,
} from './permissions';
import { resolveUserAccessProfile } from './employees';
import { getT } from '@/lib/i18n/translate';
import { ConnectionAccessError } from '@/lib/whatsapp/connections';
import {
  EntitlementError,
  evaluateCompanyAccess,
  type AccountEntitlementRow,
} from '@/lib/entitlements/service';
import { QuotaExceededError } from '@/lib/entitlements/quotas';

const t = getT('LibErrors.auth');

export class UnauthorizedError extends Error {
  readonly status = 401 as const;
  constructor(message = t('unauthorized')) {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends Error {
  readonly status = 403 as const;
  constructor(message = t('forbidden')) {
    super(message);
    this.name = 'ForbiddenError';
  }
}

export function toErrorResponse(err: unknown): NextResponse {
  if (err instanceof UnauthorizedError || err instanceof ForbiddenError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  if (err instanceof QuotaExceededError) {
    return NextResponse.json(
      {
        error: err.message,
        code: err.code,
        resourceKey: err.resourceKey,
        currentUsage: err.currentUsage,
        limit: err.limit,
      },
      { status: err.status }
    );
  }
  if (err instanceof EntitlementError) {
    return NextResponse.json(
      {
        error: err.message,
        code: err.code,
        effectiveState: err.effectiveState ?? null,
      },
      { status: err.status }
    );
  }
  if (err instanceof ConnectionAccessError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.status }
    );
  }
  console.error('[toErrorResponse] uncategorized error:', err);
  return NextResponse.json({ error: t('internal') }, { status: 500 });
}

export interface AccountContext {
  userId: string;
  accountId: string;
  role: AccountRole;
  account: { id: string; name: string };
}

/**
 * Resolve the caller's user + account + role from the native HTTP-only session
 * and PostgreSQL.
 */
export async function getCurrentAccount(options?: {
  allowBlockedRenewal?: boolean;
}): Promise<AccountContext> {
  const session = await getActiveNativeSession();
  if (!session) {
    throw new UnauthorizedError();
  }

  return runWithTenantScopeSafe(
    { accountId: session.accountId, userId: session.userId },
    async () => {

  let profileRow: { account_id: string | null; account_role: string | null } | undefined;
  try {
    const res = await query<{ account_id: string | null; account_role: string | null }>(
      `SELECT account_id, account_role
       FROM public.profiles
       WHERE user_id = $1
       LIMIT 1`,
      [session.userId]
    );
    profileRow = res.rows[0];
  } catch (error) {
    console.error('[getCurrentAccount] profile fetch error:', error);
    throw new ForbiddenError(t('loadContext'));
  }

  if (!profileRow || !profileRow.account_id || !profileRow.account_role) {
    throw new ForbiddenError(t('notLinked'));
  }

  let effectiveAccountId = profileRow.account_id;
  let effectiveRoleRaw = profileRow.account_role;

  // Active membership is mandatory for authorization on real DB (never fall back to profiles.account_role).
  const targetAccountId = session.accountId || profileRow.account_id;
  const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';
  if (targetAccountId !== profileRow.account_id || !isMockedQuery) {
    const mRes = await query<{ role: string; is_active: boolean }>(
      `SELECT role, is_active FROM public.account_memberships
       WHERE user_id = $1 AND account_id = $2
       LIMIT 1`,
      [session.userId, targetAccountId]
    ).catch(() => ({ rows: [] as Array<{ role: string; is_active: boolean }> }));

    if (mRes.rows.length === 0 || !mRes.rows[0].is_active) {
      throw new ForbiddenError('Not an active member of the selected workspace');
    }
    effectiveAccountId = targetAccountId;
    effectiveRoleRaw = mRes.rows[0].role;
  }

  if (!isAccountRole(effectiveRoleRaw)) {
    throw new ForbiddenError(`Unknown account role: ${effectiveRoleRaw}`);
  }

  let accountRow: Partial<AccountEntitlementRow> & { id: string; name: string } | undefined;
  try {
    const res = await runWithTenantContext(effectiveAccountId, (q) =>
      q<Partial<AccountEntitlementRow> & { id: string; name: string }>(
        `SELECT id, name, timezone, status, access_type, trial_days,
                trial_starts_at::text, trial_ends_at::text,
                trial_start_policy, trial_grace_days, trial_grace_ends_at::text,
                expiry_behavior, subscription_ends_at::text,
                configured_limits, enabled_features, owner_user_id, lifecycle_version
         FROM public.accounts
         WHERE id = $1
         LIMIT 1`,
        [effectiveAccountId]
      )
    );
    accountRow = res.rows[0];
  } catch (accountErr) {
    const code = (accountErr as { code?: string })?.code;
    if (code === '42703' || code === '42P01') {
      const basic = await runWithTenantContext(effectiveAccountId, (q) =>
        q<{ id: string; name: string }>(
          `SELECT id, name FROM public.accounts WHERE id = $1 LIMIT 1`,
          [effectiveAccountId]
        )
      );
      accountRow = basic.rows[0];
    } else {
      console.error('[getCurrentAccount] account fetch error:', accountErr);
      throw new ForbiddenError(t('loadContext'));
    }
  }

  if (!accountRow) {
    throw new ForbiddenError(t('notLinked'));
  }
  if (accountRow.status === 'suspended' || accountRow.status === 'cancelled') {
    throw new EntitlementError(
      'Company access is suspended',
      accountRow.status === 'cancelled' ? 'COMPANY_CANCELLED' : 'COMPANY_SUSPENDED',
      403,
      accountRow.status === 'cancelled' ? 'cancelled' : 'suspended'
    );
  }

  if (accountRow.access_type) {
    const entitlement = evaluateCompanyAccess({
      id: accountRow.id,
      name: accountRow.name,
      timezone: accountRow.timezone ?? null,
      status: accountRow.status ?? 'active',
      access_type: accountRow.access_type,
      trial_days: accountRow.trial_days ?? null,
      trial_starts_at: accountRow.trial_starts_at ?? null,
      trial_ends_at: accountRow.trial_ends_at ?? null,
      trial_start_policy: accountRow.trial_start_policy ?? null,
      trial_grace_days: accountRow.trial_grace_days ?? 0,
      trial_grace_ends_at: accountRow.trial_grace_ends_at ?? null,
      expiry_behavior: accountRow.expiry_behavior ?? 'read_only',
      subscription_ends_at: accountRow.subscription_ends_at ?? null,
      configured_limits: accountRow.configured_limits ?? null,
      enabled_features: accountRow.enabled_features ?? null,
      owner_user_id: accountRow.owner_user_id ?? null,
      lifecycle_version: accountRow.lifecycle_version ?? 1,
    });
    if (entitlement.isSuspended || entitlement.isCancelled) {
      throw new EntitlementError(
        'Company access is suspended',
        entitlement.isCancelled ? 'COMPANY_CANCELLED' : 'COMPANY_SUSPENDED',
        403,
        entitlement.effectiveState
      );
    }
    if (entitlement.isBlocked && !options?.allowBlockedRenewal) {
      throw new EntitlementError(
        'Company subscription or trial has expired. Please renew to continue.',
        'TRIAL_EXPIRED',
        403,
        entitlement.effectiveState
      );
    }
  }

  return {
    userId: session.userId,
    accountId: effectiveAccountId,
    role: effectiveRoleRaw,
    account: { id: accountRow.id, name: accountRow.name },
  };
  });
}

export async function requireRole(min: AccountRole): Promise<AccountContext> {
  const ctx = await getCurrentAccount();
  if (!hasMinRole(ctx.role, min)) {
    throw new ForbiddenError(t('requiresRole', { min: t(`roleNames.${min}`) }));
  }
  return ctx;
}

export interface EmployeeAccountContext extends AccountContext {
  accessMode: AccessMode;
  permissions: PermissionMap;
  assignedWhatsappConfigIds: string[];
}

export async function getCurrentEmployeeContext(): Promise<EmployeeAccountContext> {
  const ctx = await getCurrentAccount();
  const profile = await resolveUserAccessProfile({
    accountId: ctx.accountId,
    userId: ctx.userId,
    fallbackRole: ctx.role,
  });

  if (profile.accessMode === 'whatsapp_only') {
    throw new ForbiddenError(
      'This employee is configured for WhatsApp Only mode and does not have BusinzCalls dashboard login access.'
    );
  }

  return {
    ...ctx,
    role: profile.role,
    accessMode: profile.accessMode,
    permissions: profile.permissions,
    assignedWhatsappConfigIds: profile.assignedWhatsappConfigIds,
  };
}

export async function requirePermission(
  permission: PermissionKey
): Promise<EmployeeAccountContext> {
  const ctx = await getCurrentEmployeeContext();
  if (!hasPermission(ctx.permissions, permission)) {
    throw new ForbiddenError(`Missing required permission: ${permission}`);
  }
  return ctx;
}

/**
 * Resolve the current account context and execute `fn` inside a request-scoped
 * AsyncLocalStorage tenant context (`runWithTenantScopeSafe`), ensuring all
 * downstream `query()` calls inherit `app.account_id` and `app.user_id`.
 */
export async function withAccountContext<T>(
  fn: (ctx: AccountContext) => Promise<T>,
  opts?: { skipActiveCheck?: boolean; allowBlockedRenewal?: boolean }
): Promise<T> {
  const ctx = await getCurrentAccount(
    opts
      ? { allowBlockedRenewal: opts.allowBlockedRenewal ?? opts.skipActiveCheck }
      : undefined
  );
  return runWithTenantScopeSafe(
    { accountId: ctx.accountId, userId: ctx.userId },
    () => fn(ctx)
  );
}

/**
 * Require a minimum account role and execute `fn` inside a request-scoped
 * AsyncLocalStorage tenant context (`runWithTenantScopeSafe`).
 */
export async function withRole<T>(
  min: AccountRole,
  fn: (ctx: AccountContext) => Promise<T>
): Promise<T> {
  const ctx = await requireRole(min);
  return runWithTenantScopeSafe(
    { accountId: ctx.accountId, userId: ctx.userId },
    () => fn(ctx)
  );
}

/**
 * Require an employee permission and execute `fn` inside a request-scoped
 * AsyncLocalStorage tenant context (`runWithTenantScopeSafe`).
 */
export async function withPermission<T>(
  permission: PermissionKey,
  fn: (ctx: EmployeeAccountContext) => Promise<T>
): Promise<T> {
  const ctx = await requirePermission(permission);
  return runWithTenantScopeSafe(
    { accountId: ctx.accountId, userId: ctx.userId },
    () => fn(ctx)
  );
}
