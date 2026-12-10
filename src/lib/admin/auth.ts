import crypto from 'node:crypto';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import type { PoolClient } from 'pg';
import { isMockedPool, getAdminPoolSafe } from '@/lib/db/tenant-query';
import { validateClientIdentity } from '@/lib/db/pool';

export const ADMIN_SESSION_COOKIE_NAME = 'bc_admin_session';
const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const ADMIN_HMAC_DOMAIN = 'businzcalls-platform-admin:';

export type PlatformAdminRole = 'super_admin' | 'support_admin' | 'billing_admin';

export interface PlatformAdminContext {
  sessionId: string;
  adminId: string;
  email: string;
  fullName: string;
  role: PlatformAdminRole;
  mfaEnabled: boolean;
  mfaVerified: boolean;
  sessionCreatedAt?: string;
}

export class AdminUnauthorizedError extends Error {
  readonly status = 401 as const;
  constructor(message = 'Super Admin authentication required') {
    super(message);
    this.name = 'AdminUnauthorizedError';
  }
}

export class AdminForbiddenError extends Error {
  readonly status = 403 as const;
  readonly code?: string;
  constructor(message = 'Super Admin access forbidden', code?: string) {
    super(message);
    this.name = 'AdminForbiddenError';
    this.code = code;
  }
}

export function toAdminErrorResponse(err: unknown): NextResponse {
  if (err instanceof AdminUnauthorizedError) {
    return NextResponse.json({ error: err.message }, { status: 401 });
  }
  if (err instanceof AdminForbiddenError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: 403 }
    );
  }
  console.error('[admin/auth] error:', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

function getAdminSessionSecret(): string {
  const isProd = process.env.NODE_ENV === 'production';
  const secret = isProd
    ? process.env.ADMIN_SESSION_SECRET
    : process.env.ADMIN_SESSION_SECRET ||
      process.env.AUTH_SESSION_SECRET ||
      process.env.ENCRYPTION_KEY;
  if (!secret || secret.length < 32) {
    throw new Error(
      isProd
        ? 'ADMIN_SESSION_SECRET (>= 32 chars) is required in production.'
        : 'ADMIN_SESSION_SECRET (or AUTH_SESSION_SECRET) is required.'
    );
  }
  if (
    isProd &&
    ((process.env.AUTH_SESSION_SECRET && secret === process.env.AUTH_SESSION_SECRET) ||
      (process.env.ENCRYPTION_KEY && secret === process.env.ENCRYPTION_KEY))
  ) {
    throw new Error(
      'ADMIN_SESSION_SECRET must be distinct from AUTH_SESSION_SECRET and ENCRYPTION_KEY in production.'
    );
  }
  return secret;
}

export function hashAdminToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function signAdminCookie(rawToken: string): string {
  const sig = crypto
    .createHmac('sha256', getAdminSessionSecret())
    .update(`${ADMIN_HMAC_DOMAIN}${rawToken}`)
    .digest('base64url');
  return `${rawToken}.${sig}`;
}

export function verifySignedAdminCookie(cookieValue: string): string | null {
  const dot = cookieValue.lastIndexOf('.');
  if (dot <= 0) return null;
  const rawToken = cookieValue.slice(0, dot);
  const sig = cookieValue.slice(dot + 1);
  if (!rawToken || !sig) return null;

  const expected = crypto
    .createHmac('sha256', getAdminSessionSecret())
    .update(`${ADMIN_HMAC_DOMAIN}${rawToken}`)
    .digest('base64url');

  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }
  return rawToken;
}

/**
 * Execute platform-admin DB work inside a transaction with `app.platform_admin_context = '1'`
 * scoped locally to the transaction (`is_local = true`).
 */
export async function withPlatformAdminContext<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const pool = getAdminPoolSafe();
  const client = await pool.connect();
  let failed = false;
  try {
    if (!isMockedPool()) {
      await validateClientIdentity('admin', client);
    }
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.platform_admin_context', '1', true)`);
    const res = await fn(client);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    failed = true;
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release(failed);
  }
}

export async function createAdminSession(params: {
  adminId: string;
  mfaVerified: boolean;
  ipAddress?: string | null;
  userAgent?: string | null;
}): Promise<{ sessionId: string; cookieValue: string; expiresAt: Date }> {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashAdminToken(rawToken);
  const expiresAt = new Date(Date.now() + ADMIN_SESSION_TTL_MS);

  const inserted = await withPlatformAdminContext(async (client) => {
    const res = await client.query<{ id: string }>(
      `INSERT INTO public.platform_admin_sessions (
         admin_id, token_hash, mfa_verified, ip_address, user_agent, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        params.adminId,
        tokenHash,
        params.mfaVerified,
        params.ipAddress ?? null,
        params.userAgent ?? null,
        expiresAt.toISOString(),
      ]
    );
    return res.rows[0];
  });

  return {
    sessionId: inserted.id,
    cookieValue: signAdminCookie(rawToken),
    expiresAt,
  };
}

export async function getActiveAdminSession(
  rawCookie?: string | null
): Promise<PlatformAdminContext | null> {
  let cookieVal = rawCookie;
  if (cookieVal === undefined) {
    const store = await cookies();
    cookieVal = store.get(ADMIN_SESSION_COOKIE_NAME)?.value ?? null;
  }
  if (!cookieVal) return null;

  const rawToken = verifySignedAdminCookie(cookieVal);
  if (!rawToken) return null;

  const tokenHash = hashAdminToken(rawToken);
  return withPlatformAdminContext(async (client) => {
    const res = await client.query<{
      session_id: string;
      admin_id: string;
      email: string;
      full_name: string;
      role: string;
      mfa_enabled: boolean;
      mfa_verified: boolean;
      session_created_at: string;
    }>(
      `SELECT s.id AS session_id,
              a.id AS admin_id,
              a.email,
              a.full_name,
              a.role,
              a.mfa_enabled,
              s.mfa_verified,
              s.created_at::text AS session_created_at
       FROM public.platform_admin_sessions s
       JOIN public.platform_admins a ON a.id = s.admin_id
       WHERE s.token_hash = $1
         AND s.revoked_at IS NULL
         AND s.expires_at > now()
         AND a.is_active = true
       LIMIT 1`,
      [tokenHash]
    );
    const row = res.rows[0];
    if (!row) return null;

    await client.query(
      `UPDATE public.platform_admin_sessions SET last_seen_at = now() WHERE id = $1`,
      [row.session_id]
    );

    const role: PlatformAdminRole =
      row.role === 'super_admin' ||
      row.role === 'support_admin' ||
      row.role === 'billing_admin'
        ? row.role
        : 'support_admin';

    return {
      sessionId: row.session_id,
      adminId: row.admin_id,
      email: row.email,
      fullName: row.full_name,
      role,
      mfaEnabled: row.mfa_enabled,
      mfaVerified: row.mfa_verified,
      sessionCreatedAt: row.session_created_at,
    };
  });
}

export async function requireSuperAdmin(options?: {
  allowPendingMfa?: boolean;
  allowedRoles?: PlatformAdminRole[];
}): Promise<PlatformAdminContext> {
  const ctx = await getActiveAdminSession();
  if (!ctx) {
    throw new AdminUnauthorizedError();
  }
  if (!ctx.mfaVerified && !options?.allowPendingMfa) {
    throw new AdminForbiddenError(
      ctx.mfaEnabled ? 'MFA verification required' : 'MFA enrollment required',
      'MFA_REQUIRED'
    );
  }
  const allowed = options?.allowedRoles ?? ['super_admin'];
  if (!allowed.includes(ctx.role)) {
    throw new AdminForbiddenError('Insufficient platform admin privileges', 'INSUFFICIENT_ROLE');
  }
  return ctx;
}

export async function revokeAdminSession(sessionId: string): Promise<void> {
  await withPlatformAdminContext(async (client) => {
    await client.query(
      `UPDATE public.platform_admin_sessions SET revoked_at = now() WHERE id = $1`,
      [sessionId]
    );
  });
}

export async function recordPlatformAuditLog(params: {
  adminId?: string | null;
  adminEmail?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  ipAddress?: string | null;
  details?: Record<string, unknown>;
  client?: PoolClient;
}): Promise<void> {
  const exec = async (client: PoolClient) => {
    await client.query(
      `INSERT INTO public.platform_audit_logs (
         admin_id, admin_email, action, target_type, target_id, ip_address, details
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        params.adminId ?? null,
        params.adminEmail ?? null,
        params.action,
        params.targetType ?? null,
        params.targetId ?? null,
        params.ipAddress ?? null,
        JSON.stringify(params.details ?? {}),
      ]
    );
  };

  if (params.client) {
    await exec(params.client);
    return;
  }
  await withPlatformAdminContext(exec);
}

export function setAdminSessionCookie(
  response: NextResponse,
  cookieValue: string,
  expiresAt: Date
): void {
  response.cookies.set(ADMIN_SESSION_COOKIE_NAME, cookieValue, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    expires: expiresAt,
  });
}

export function clearAdminSessionCookie(response: NextResponse): void {
  response.cookies.set(ADMIN_SESSION_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 0,
  });
}
