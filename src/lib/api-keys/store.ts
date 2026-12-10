// ============================================================
// API key store — the *auth-path* data access for public API keys.
//
// Only the read side lives here, and deliberately so: it runs with
// the service-role client because a public-API caller has no Supabase
// session, so RLS (which keys off `auth.uid()`) can't scope the
// lookup. The management side (list / create / revoke) runs in the
// dashboard under a real cookie session and goes through the RLS
// client *inline* in the route handlers — same pattern as
// `/api/account/invitations`. Keeping the RLS-bypassing surface tiny
// and read-only here makes it easy to audit.
// ============================================================

import { query } from '@/lib/db/pool';
import { isMockedPool, runServiceQuery, runWithTenantContext } from '@/lib/db/tenant-query';
import { ApiError } from '@/lib/api/v1/respond';

/** Shape of an `api_keys` row as the auth path consumes it. */
export interface ApiKeyRow {
  id: string;
  account_id: string;
  created_by: string | null;
  name: string;
  scopes: string[];
  expires_at: string | null;
  revoked_at: string | null;
}

/**
 * Look up an *active* key by its SHA-256 hash. Returns null if no
 * row matches, or if the matching row is revoked or expired — so
 * callers never have to re-check liveness. Uses the service-role
 * client (RLS-bypassing); the hash is the only credential, so this
 * is the moment that establishes the caller's account.
 */
export async function findActiveKeyByHash(
  hash: string
): Promise<ApiKeyRow | null> {
  const sql = isMockedPool()
    ? `SELECT id, account_id, created_by, name, scopes, expires_at, revoked_at
       FROM public.api_keys
       WHERE key_hash = $1
       LIMIT 1`
    : `SELECT id, account_id, created_by, name, scopes, expires_at::text, revoked_at::text
       FROM public.lookup_api_key_by_hash($1)`;
  const { rows, rowCount } = await runServiceQuery<{
    id: string;
    account_id: string;
    created_by: string | null;
    name: string;
    scopes: string[];
    expires_at: string | null;
    revoked_at: string | null;
  }>(
    'auth',
    sql,
    [hash]
  ).catch((error) => {
    console.error('[api-keys/store] lookup error:', error instanceof Error ? error.message : error);
    throw new ApiError(
      'unavailable',
      'API key verification is temporarily unavailable; retry shortly',
      503
    );
  });

  const data = rowCount && rowCount > 0 ? rows[0] : null;
  if (!data) return null;

  // Liveness checks in JS rather than SQL so the failure modes are
  // explicit and the index stays a simple equality lookup.
  if (data.revoked_at) return null;
  if (data.expires_at && new Date(data.expires_at).getTime() <= Date.now()) {
    return null;
  }

  return data as ApiKeyRow;
}

/**
 * Fetch the account name for a resolved key, so `/api/v1/me` and any
 * future endpoint can echo it without a second round trip in the
 * route. Service-role; the key already proved account membership.
 */
export async function getAccountName(
  accountId: string
): Promise<string | null> {
  try {
    const res = await runWithTenantContext(accountId, (q) =>
      q<{ name: string }>(
        `SELECT name FROM public.accounts WHERE id = $1 LIMIT 1`,
        [accountId]
      )
    );
    return res.rows[0]?.name ?? null;
  } catch {
    return null;
  }
}

/**
 * Best-effort `last_used_at` bump. Fire-and-forget from the auth
 * path — a failed update just means the "last used" column lags;
 * it must never fail the request the caller is actually making.
 */
export function touchLastUsed(id: string, accountId?: string): void {
  const exec = accountId
    ? runWithTenantContext(accountId, (q) =>
        q(`UPDATE public.api_keys SET last_used_at = now() WHERE id = $1`, [id])
      )
    : query(`UPDATE public.api_keys SET last_used_at = now() WHERE id = $1`, [id]);
  void exec.catch((error) => {
    console.warn(
      '[api-keys/store] last_used_at bump failed:',
      error instanceof Error ? error.message : error
    );
  });
}
