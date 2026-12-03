import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { runNativeMigrations } from './migrate';
import { checkDbHealth, closePool, query, withTenantTransaction } from './pool';
import { hashPassword, verifyPassword } from '../auth/password';
import {
  consumePasswordReset,
  createNativeSession,
  createPasswordReset,
  getActiveNativeSession,
  hasRequiredRole,
  revokeNativeSession,
} from '../auth/session';

function hasLocalPostgres(): boolean {
  try {
    execFileSync('which', ['initdb'], { stdio: 'ignore' });
    execFileSync('which', ['pg_ctl'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 55432));
    });
    srv.on('error', reject);
  });
}

describe.skipIf(!hasLocalPostgres())('Native PostgreSQL Step A Integration', () => {
  let pgDir: string;
  let port: number;
  let adminUrl: string;
  let appUrl: string;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevSecret = process.env.AUTH_SESSION_SECRET;

  beforeAll(async () => {
    pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-pg-test-'));
    port = await getFreePort();
    execFileSync('initdb', ['-D', pgDir, '-U', 'postgres', '-A', 'trust'], {
      stdio: 'ignore',
    });
    execFileSync(
      'pg_ctl',
      ['-D', pgDir, '-l', path.join(pgDir, 'pg.log'), '-o', `-p ${port} -k ${pgDir} -h 127.0.0.1`, 'start'],
      { stdio: 'ignore' }
    );

    const basePool = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres`,
    });
    await basePool.query('CREATE DATABASE businzcalls;');
    await basePool.query(
      "CREATE ROLE businzcalls_app LOGIN PASSWORD 'app_test_pw' NOSUPERUSER NOBYPASSRLS;"
    );
    await basePool.query('GRANT ALL PRIVILEGES ON DATABASE businzcalls TO businzcalls_app;');
    await basePool.end();

    adminUrl = `postgresql://postgres@127.0.0.1:${port}/businzcalls`;
    appUrl = `postgresql://businzcalls_app:app_test_pw@127.0.0.1:${port}/businzcalls`;

    const res = await runNativeMigrations({ connectionString: adminUrl });
    expect(res.applied).toContain('0001_native_foundation.sql');

    // Grant table privileges to restricted runtime role (non-superuser, no BYPASSRLS)
    const migPool = new Pool({ connectionString: adminUrl });
    await migPool.query(
      'GRANT USAGE ON SCHEMA public TO businzcalls_app; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO businzcalls_app;'
    );
    await migPool.end();

    process.env.DATABASE_URL = appUrl;
    process.env.AUTH_SESSION_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  }, 30_000);

  afterAll(async () => {
    await closePool();
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevSecret === undefined) delete process.env.AUTH_SESSION_SECRET;
    else process.env.AUTH_SESSION_SECRET = prevSecret;

    if (pgDir) {
      try {
        execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], {
          stdio: 'ignore',
        });
      } catch {}
      fs.rmSync(pgDir, { recursive: true, force: true });
    }
  });

  it('passes DB health check and enforces non-superuser runtime role', async () => {
    const health = await checkDbHealth();
    expect(health.ok).toBe(true);
    const roleInfo = await query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    expect(roleInfo.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it('supports user creation, login, session verification, revocation, password reset, and tenant RLS', async () => {
    // Create Account A + User A (owner) and Account B + User B (agent)
    const accA = (
      await query<{ id: string }>(
        "INSERT INTO public.accounts (name) VALUES ('Company A') RETURNING id"
      )
    ).rows[0].id;
    const accB = (
      await query<{ id: string }>(
        "INSERT INTO public.accounts (name) VALUES ('Company B') RETURNING id"
      )
    ).rows[0].id;

    const hashA = await hashPassword('AlphaPass123!');
    const hashB = await hashPassword('BetaPass123!');

    const userA = (
      await query<{ id: string }>(
        'INSERT INTO public.users (email, password_hash) VALUES ($1, $2) RETURNING id',
        ['alice@companya.com', hashA]
      )
    ).rows[0].id;
    const userB = (
      await query<{ id: string }>(
        'INSERT INTO public.users (email, password_hash) VALUES ($1, $2) RETURNING id',
        ['bob@companyb.com', hashB]
      )
    ).rows[0].id;

    await query(
      "INSERT INTO public.profiles (user_id, account_id, account_role, full_name) VALUES ($1, $2, 'owner', 'Alice')",
      [userA, accA]
    );
    await query(
      "INSERT INTO public.profiles (user_id, account_id, account_role, full_name) VALUES ($1, $2, 'agent', 'Bob')",
      [userB, accB]
    );

    expect(await verifyPassword('AlphaPass123!', hashA)).toBe(true);
    expect(hasRequiredRole('owner', 'admin')).toBe(true);
    expect(hasRequiredRole('agent', 'admin')).toBe(false);

    // Session creation & DB-backed verification
    const sessA = await createNativeSession({ userId: userA, accountId: accA });
    const sessB = await createNativeSession({ userId: userB, accountId: accB });

    const activeA = await getActiveNativeSession(sessA.cookieValue);
    expect(activeA?.userId).toBe(userA);
    expect(activeA?.accountId).toBe(accA);
    expect(activeA?.role).toBe('owner');

    // Tenant isolation via transaction-scoped SET LOCAL + RLS
    const rowsSeenByA = await withTenantTransaction(
      { accountId: accA, userId: userA },
      async (client) => {
        const res = await client.query<{ account_id: string }>(
          'SELECT account_id FROM public.user_sessions'
        );
        return res.rows.map((r) => r.account_id);
      }
    );
    expect(rowsSeenByA).toEqual([accA]);
    expect(rowsSeenByA).not.toContain(accB);

    // Verify transaction-scoped context did NOT leak to next pooled query
    const leakedSetting = await query<{ val: string | null }>(
      "SELECT NULLIF(current_setting('app.account_id', true), '') AS val"
    );
    expect(leakedSetting.rows[0].val).toBeNull();

    // Session revocation
    expect(await revokeNativeSession(sessB.sessionId, userB)).toBe(true);
    expect(await getActiveNativeSession(sessB.cookieValue)).toBeNull();

    // Password reset invalidates all active sessions
    const reset = await createPasswordReset('alice@companya.com');
    expect(reset).not.toBeNull();
    const newHashA = await hashPassword('NewAlphaPass456!');
    expect(await consumePasswordReset(reset!.rawToken, newHashA)).toBe(true);
    expect(await getActiveNativeSession(sessA.cookieValue)).toBeNull();
  });
});
