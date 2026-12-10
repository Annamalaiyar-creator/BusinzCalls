import crypto from 'node:crypto';
import { cookies } from 'next/headers';
import { and, eq, isNull } from 'drizzle-orm';
import { getDb, query, schema } from '@/lib/db';
import { withServiceTransaction } from '@/lib/db/pool';
import { isMockedPool, runServiceQuery } from '@/lib/db/tenant-query';

export const SESSION_COOKIE_NAME = 'bc_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const RESET_TTL_MS = 60 * 60 * 1000; // 1 hour

export type NativeRole = 'owner' | 'admin' | 'agent' | 'viewer';

const ROLE_RANK: Record<NativeRole, number> = {
  viewer: 0,
  agent: 1,
  admin: 2,
  owner: 3,
};

export interface NativeSessionContext {
  sessionId: string;
  userId: string;
  email: string;
  accountId: string;
  role: NativeRole;
  fullName: string | null;
}

function getSessionSecret(): string {
  const isProd = process.env.NODE_ENV === 'production';
  const secret = isProd
    ? process.env.AUTH_SESSION_SECRET
    : process.env.AUTH_SESSION_SECRET || process.env.ENCRYPTION_KEY;
  if (!secret || secret.length < 32) {
    throw new Error(
      isProd
        ? 'AUTH_SESSION_SECRET (>= 32 chars) is required in production.'
        : 'AUTH_SESSION_SECRET (or 64-char ENCRYPTION_KEY) is required.'
    );
  }
  if (isProd && process.env.ENCRYPTION_KEY && secret === process.env.ENCRYPTION_KEY) {
    throw new Error('AUTH_SESSION_SECRET must be distinct from ENCRYPTION_KEY in production.');
  }
  return secret;
}

export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function signSessionCookie(rawToken: string): string {
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(rawToken)
    .digest('base64url');
  return `${rawToken}.${sig}`;
}

export function verifySignedSessionCookie(cookieValue: string): string | null {
  const dot = cookieValue.lastIndexOf('.');
  if (dot <= 0) return null;
  const rawToken = cookieValue.slice(0, dot);
  const sig = cookieValue.slice(dot + 1);
  if (!rawToken || !sig) return null;

  const expected = crypto
    .createHmac('sha256', getSessionSecret())
    .update(rawToken)
    .digest('base64url');

  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }
  return rawToken;
}

export async function createNativeSession(params: {
  userId: string;
  accountId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}): Promise<{ sessionId: string; cookieValue: string; expiresAt: Date }> {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  const insertedId = await withServiceTransaction(
    'auth',
    async (client) => {
      const res = await client.query<{ id: string }>(
        `INSERT INTO public.user_sessions (user_id, account_id, token_hash, ip_address, user_agent, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [
          params.userId,
          params.accountId,
          tokenHash,
          params.ipAddress ?? null,
          params.userAgent ?? null,
          expiresAt,
        ]
      );
      return res.rows[0].id;
    },
    { accountId: params.accountId, userId: params.userId }
  );

  return {
    sessionId: insertedId,
    cookieValue: signSessionCookie(rawToken),
    expiresAt,
  };
}

/**
 * Always verifies BOTH the signed cookie AND the backing PostgreSQL
 * `user_sessions` row (`revoked_at IS NULL AND expires_at > now()`).
 * Never trusts cookie signature alone.
 */
export async function getActiveNativeSession(
  rawCookie?: string | null
): Promise<NativeSessionContext | null> {
  let cookieVal = rawCookie;
  if (cookieVal === undefined) {
    const store = await cookies();
    cookieVal = store.get(SESSION_COOKIE_NAME)?.value ?? null;
  }
  if (!cookieVal) return null;

  const rawToken = verifySignedSessionCookie(cookieVal);
  if (!rawToken) return null;

  const tokenHash = hashToken(rawToken);
  const res = isMockedPool()
    ? await query<{
        session_id: string;
        user_id: string;
        email: string;
        account_id: string;
        account_role: string;
        full_name: string | null;
      }>(
        `SELECT
           s.id AS session_id,
           u.id AS user_id,
           u.email,
           s.account_id,
           COALESCE(m.role, p.account_role) AS account_role,
           p.full_name
         FROM public.user_sessions s
         JOIN public.users u ON u.id = s.user_id
         JOIN public.profiles p ON p.user_id = u.id
         JOIN public.accounts a ON a.id = s.account_id
         LEFT JOIN public.account_memberships m
           ON m.user_id = u.id AND m.account_id = s.account_id AND m.is_active = true
         LEFT JOIN public.account_memberships m_any
           ON m_any.user_id = u.id AND m_any.account_id = s.account_id
         WHERE s.token_hash = $1
           AND s.revoked_at IS NULL
           AND s.expires_at > now()
           AND (m.id IS NOT NULL OR (p.account_id = s.account_id AND m_any.id IS NULL))
           AND COALESCE(a.status, 'active') NOT IN ('suspended', 'cancelled')
         LIMIT 1`,
        [tokenHash]
      )
    : await runServiceQuery<{
        session_id: string;
        user_id: string;
        email: string;
        account_id: string;
        account_role: string;
        full_name: string | null;
      }>('auth', `SELECT * FROM public.lookup_active_native_session($1)`, [tokenHash]);

  const row = res.rows[0];
  if (!row) return null;

  const role = (['owner', 'admin', 'agent', 'viewer'].includes(row.account_role)
    ? row.account_role
    : 'viewer') as NativeRole;

  return {
    sessionId: row.session_id,
    userId: row.user_id,
    email: row.email,
    accountId: row.account_id,
    role,
    fullName: row.full_name,
  };
}

export function hasRequiredRole(
  actual: NativeRole,
  minimum: NativeRole
): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[minimum];
}

export async function revokeNativeSession(
  sessionId: string,
  userId: string
): Promise<boolean> {
  if (isMockedPool()) {
    const db = getDb();
    const updated = await db
      .update(schema.userSessions)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(schema.userSessions.id, sessionId),
          eq(schema.userSessions.userId, userId),
          isNull(schema.userSessions.revokedAt)
        )
      )
      .returning({ id: schema.userSessions.id });
    return updated.length > 0;
  }
  const updated = await withServiceTransaction(
    'auth',
    (client) =>
      client.query<{ id: string }>(
        `UPDATE public.user_sessions
         SET revoked_at = now()
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
         RETURNING id`,
        [sessionId, userId]
      ),
    { accountId: '', userId }
  );
  return updated.rows.length > 0;
}

export async function revokeAllUserSessions(userId: string): Promise<void> {
  if (isMockedPool()) {
    const db = getDb();
    await db
      .update(schema.userSessions)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(schema.userSessions.userId, userId),
          isNull(schema.userSessions.revokedAt)
        )
      );
    return;
  }
  await withServiceTransaction(
    'auth',
    (client) =>
      client.query(
        `UPDATE public.user_sessions
         SET revoked_at = now()
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId]
      ),
    { accountId: '', userId }
  );
}

export async function createPasswordReset(email: string): Promise<{
  rawToken: string;
  expiresAt: Date;
} | null> {
  const normalized = email.trim().toLowerCase();
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + RESET_TTL_MS);

  const res = await runServiceQuery<{ created: boolean }>(
    'auth',
    `SELECT public.create_password_reset_token($1, $2, $3::timestamptz) AS created`,
    [normalized, tokenHash, expiresAt.toISOString()]
  );

  if (!res.rows[0]?.created) return null;
  return { rawToken, expiresAt };
}

export async function consumePasswordReset(
  rawToken: string,
  newPasswordHash: string
): Promise<boolean> {
  const tokenHash = hashToken(rawToken);
  const res = await runServiceQuery<{ user_id: string | null }>(
    'auth',
    `SELECT public.consume_password_reset_token($1, $2) AS user_id`,
    [tokenHash, newPasswordHash]
  );

  return Boolean(res.rows[0]?.user_id);
}

export function sessionCookieOptions(expiresAt: Date) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    expires: expiresAt,
  };
}
