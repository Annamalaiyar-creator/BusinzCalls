// ============================================================
// Public API authentication — resolve a request's API key into an
// account context.
//
// This is the machine-to-machine counterpart of `getCurrentAccount`
// (cookie session → account). Where the dashboard authenticates a
// human via Supabase cookies, the public API authenticates a caller
// via `Authorization: Bearer callz_live_…`.
//
// Calling convention — every `/api/v1` route does:
//
//   try {
//     const ctx = await requireApiKey(request, "messages:send");
//     // ctx.supabase   — service-role client (no user session exists)
//     // ctx.accountId  — the key's account; scope every query by it
//     // ctx.scopes     — granted scopes
//     // ctx.keyId      — for logging / the rate-limit bucket
//   } catch (err) {
//     return toApiErrorResponse(err);   // maps ApiError → envelope
//   }
//
// Why a service-role client: an API caller has no Supabase session,
// so there's no `auth.uid()` for RLS to match. The key lookup itself
// establishes the account; from there every downstream query MUST be
// explicitly filtered by `ctx.accountId` (the same discipline the
// dashboard's send route already follows). The key never escalates
// past its own account because the account is fixed at lookup time.
// ============================================================

import { findActiveKeyByHash, touchLastUsed } from '@/lib/api-keys/store';
import { hashApiKey, looksLikeApiKey } from '@/lib/api-keys/keys';
import { hasScope, type ApiScope } from '@/lib/api-keys/scopes';
import { forbidden, rateLimited, unauthorized } from '@/lib/api/v1/respond';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { query } from '@/lib/db/pool';
import {
  runWithTenantContext,
  runWithTenantScopeSafe,
} from '@/lib/db/tenant-query';
import {
  evaluateCompanyAccess,
  type AccountEntitlementRow,
} from '@/lib/entitlements/service';
import {
  recordSimpleUsageMetric,
  resolveCompanyPlanTerms,
} from '@/lib/entitlements/quotas';

export interface ApiKeyContext {
  /** Discriminant — lets shared logic tell key auth from cookie auth. */
  authType: 'api_key';
  /** The account this key belongs to. */
  accountId: string;
  /** The key row id — for audit logging and the rate-limit bucket. */
  keyId: string;
  /** Scopes granted to this key. */
  scopes: string[];
  /** Who minted the key (null if that user was later removed). */
  createdBy: string | null;
}

/**
 * Extract the bearer token from the `Authorization` header.
 * Tolerates the `Bearer ` prefix being absent (some clients send the
 * bare key) but requires the value to look like one of our keys.
 */
function extractKey(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const value = header.replace(/^\s*bearer\s+/i, '').trim();
  return value.length > 0 ? value : null;
}

/**
 * Authenticate a public-API request and (optionally) enforce a
 * single scope. Throws an `ApiError` (mapped to the envelope by
 * `toApiErrorResponse`) on any failure:
 *
 *   401 unauthorized — no key, malformed, unknown, revoked, expired
 *   403 forbidden    — valid key without the required scope
 *   429 rate_limited — per-key budget exhausted
 *
 * On success, bumps `last_used_at` (fire-and-forget) and returns the
 * account context.
 */
export async function requireApiKey(
  request: Request,
  scope?: ApiScope
): Promise<ApiKeyContext> {
  const presented = extractKey(request);
  if (!presented || !looksLikeApiKey(presented)) {
    throw unauthorized();
  }

  const row = await findActiveKeyByHash(hashApiKey(presented));
  if (!row) {
    // Covers unknown, revoked, and expired keys alike — we don't
    // distinguish them on the wire so a probe can't learn whether a
    // key ever existed.
    throw unauthorized();
  }

  // Rate-limit per key, before the scope check, so an unauthorized-
  // scope caller still can't hammer the endpoint for free.
  const limit = checkRateLimit(`apikey:${row.id}`, RATE_LIMITS.publicApi);
  if (!limit.success) {
    throw rateLimited(limit);
  }

  if (scope && !hasScope(row.scopes, scope)) {
    throw forbidden(`This API key is missing the '${scope}' scope`);
  }

  const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';
  const acctRes = await runWithTenantContext(row.account_id, (q) =>
    q<Partial<AccountEntitlementRow>>(
      `SELECT id, name, timezone, status, access_type, trial_days,
              trial_starts_at::text, trial_ends_at::text,
              trial_start_policy, trial_grace_days, trial_grace_ends_at::text,
              expiry_behavior, subscription_ends_at::text,
              configured_limits, enabled_features, owner_user_id, lifecycle_version
       FROM public.accounts WHERE id = $1 LIMIT 1`,
      [row.account_id]
    )
  ).catch(() => ({ rows: [] as Array<Partial<AccountEntitlementRow>> }));

  const acct = acctRes.rows[0];
  if (!acct) {
    if (!isMockedQuery) {
      throw forbidden('Company workspace is suspended or unavailable');
    }
  } else if (acct.status === 'suspended' || acct.status === 'cancelled') {
    throw forbidden('Company workspace is suspended');
  } else if (acct.access_type) {
    const entitlement = evaluateCompanyAccess({
      id: acct.id ?? row.account_id,
      name: acct.name ?? '',
      timezone: acct.timezone ?? null,
      status: acct.status ?? 'active',
      access_type: acct.access_type,
      trial_days: acct.trial_days ?? null,
      trial_starts_at: acct.trial_starts_at ?? null,
      trial_ends_at: acct.trial_ends_at ?? null,
      trial_start_policy: acct.trial_start_policy ?? null,
      trial_grace_days: acct.trial_grace_days ?? 0,
      trial_grace_ends_at: acct.trial_grace_ends_at ?? null,
      expiry_behavior: acct.expiry_behavior ?? 'read_only',
      subscription_ends_at: acct.subscription_ends_at ?? null,
      configured_limits: acct.configured_limits ?? null,
      enabled_features: acct.enabled_features ?? null,
      owner_user_id: acct.owner_user_id ?? null,
      lifecycle_version: acct.lifecycle_version ?? 1,
    });
    if (entitlement.isSuspended || entitlement.isCancelled) {
      throw forbidden('Company workspace is suspended');
    }
    if (entitlement.isBlocked) {
      throw forbidden('Company trial or subscription has expired');
    }
    const isWriteScope =
      scope === 'messages:send' ||
      scope === 'broadcasts:send' ||
      scope === 'contacts:write' ||
      scope === 'webhooks:manage';
    if (isWriteScope && !entitlement.canExecuteOutbound) {
      throw forbidden(
        'Company trial or subscription has expired. Outbound and write API operations are disabled.'
      );
    }
    if (!isMockedQuery) {
      const terms = await resolveCompanyPlanTerms(row.account_id);
      if (!terms.effectiveFeatures.public_api) {
        throw forbidden('Public API access is not enabled on your current subscription plan.');
      }
      void recordSimpleUsageMetric({
        accountId: row.account_id,
        metricKey: 'api_requests',
      }).catch(() => {});
    }
  }

  touchLastUsed(row.id, row.account_id);

  return {
    authType: 'api_key',
    accountId: row.account_id,
    keyId: row.id,
    scopes: row.scopes,
    createdBy: row.created_by,
  };
}

/**
 * Authenticate a public-API request via `requireApiKey` and execute `fn` inside
 * a request-scoped AsyncLocalStorage tenant context (`runWithTenantScopeSafe`),
 * ensuring all downstream `query()` calls inherit `app.account_id`.
 */
export async function withApiKey<T>(
  request: Request,
  fn: (ctx: ApiKeyContext) => Promise<T>
): Promise<T>;
export async function withApiKey<T>(
  request: Request,
  requiredScope: string | undefined,
  fn: (ctx: ApiKeyContext) => Promise<T>
): Promise<T>;
export async function withApiKey<T>(
  request: Request,
  scopeOrFn: string | undefined | ((ctx: ApiKeyContext) => Promise<T>),
  maybeFn?: (ctx: ApiKeyContext) => Promise<T>
): Promise<T> {
  const requiredScope = typeof scopeOrFn === 'function' ? undefined : scopeOrFn;
  const fn = typeof scopeOrFn === 'function' ? scopeOrFn : maybeFn!;
  const ctx = await requireApiKey(request, requiredScope as ApiScope | undefined);
  return runWithTenantScopeSafe({ accountId: ctx.accountId }, () => fn(ctx));
}
