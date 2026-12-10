import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashInviteToken } from './invitations';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

describe('0009 secure invitation redemption (businzcalls_app + RLS)', () => {
  let pgDir: string;
  let adminPool: Pool;
  let appPool: Pool;
  let authPool: Pool;

  beforeAll(async () => {
    pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-inv0009-'));
    const port = await getFreePort();
    execFileSync('initdb', ['-D', pgDir, '-U', 'postgres', '-A', 'trust', '--no-sync'], {
      stdio: 'ignore',
    });
    execFileSync(
      'pg_ctl',
      ['-D', pgDir, '-o', `-p ${port} -k ${pgDir}`, '-l', path.join(pgDir, 'pg.log'), 'start'],
      { stdio: 'ignore' }
    );

    const adminUrl = `postgresql://postgres@127.0.0.1:${port}/businzcalls`;
    const appUrl = `postgresql://businzcalls_app:testpass@127.0.0.1:${port}/businzcalls`;
    const authUrl = `postgresql://businzcalls_auth:testpass@127.0.0.1:${port}/businzcalls`;
    execFileSync(
      'psql',
      [`postgresql://postgres@127.0.0.1:${port}/postgres`, '-c', 'CREATE DATABASE businzcalls;'],
      { stdio: 'ignore' }
    );
    execFileSync(
      'psql',
      [
        adminUrl,
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        `CREATE ROLE businzcalls_migrator LOGIN PASSWORD 'testpass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
         CREATE ROLE businzcalls_app LOGIN PASSWORD 'testpass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
         CREATE ROLE businzcalls_admin LOGIN PASSWORD 'testpass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
         CREATE ROLE businzcalls_auth LOGIN PASSWORD 'testpass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
         CREATE ROLE businzcalls_worker LOGIN PASSWORD 'testpass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
         CREATE ROLE businzcalls_webhook LOGIN PASSWORD 'testpass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;`,
      ],
      { stdio: 'ignore' }
    );

    const migDir = path.join(process.cwd(), 'db/migrations');
    for (const f of fs.readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
      execFileSync('psql', [adminUrl, '-v', 'ON_ERROR_STOP=1', '-f', path.join(migDir, f)], {
        stdio: 'ignore',
      });
    }
    execFileSync(
      'psql',
      [
        adminUrl,
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        'GRANT USAGE ON SCHEMA public TO businzcalls_app, businzcalls_auth; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO businzcalls_app; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO businzcalls_app;',
      ],
      { stdio: 'ignore' }
    );

    adminPool = new Pool({ connectionString: adminUrl });
    appPool = new Pool({ connectionString: appUrl });
    authPool = new Pool({ connectionString: authUrl });
  }, 30_000);

  afterAll(async () => {
    await authPool?.end().catch(() => {});
    await appPool?.end().catch(() => {});
    await adminPool?.end().catch(() => {});
    if (pgDir) {
      try {
        execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
      } catch {}
      fs.rmSync(pgDir, { recursive: true, force: true });
    }
  });

  async function seedUser(email: string, acctName: string, role = 'owner') {
    const acct = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO public.accounts (name) VALUES ($1) RETURNING id`,
        [acctName]
      )
    ).rows[0].id;
    const uid = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO public.users (email, password_hash) VALUES ($1, 'scrypt$00$00') RETURNING id`,
        [email]
      )
    ).rows[0].id;
    await adminPool.query(
      `INSERT INTO public.profiles (user_id, account_id, account_role, email, full_name)
       VALUES ($1, $2, $3, $4, 'Test User')`,
      [uid, acct, role, email]
    );
    return { acct, uid };
  }

  async function seedInvite(acctId: string, opts?: { email?: string | null; role?: string }) {
    const token = crypto.randomBytes(32).toString('base64url');
    const hash = hashInviteToken(token);
    const id = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO public.account_invitations (account_id, email, role, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '1 day')
         RETURNING id`,
        [acctId, opts?.email ?? null, opts?.role ?? 'agent', hash]
      )
    ).rows[0].id;
    return { id, token, hash };
  }

  async function callRedeemAsApp(
    ctx: { accountId?: string; userId?: string } | null,
    tokenHash: string,
    userId: string,
    email: string | null
  ) {
    const client = await authPool.connect();
    try {
      await client.query('BEGIN');
      if (ctx) {
        await client.query(
          `SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)`,
          [ctx.accountId ?? '', ctx.userId ?? '']
        );
      }
      const res = await client.query<{
        status: number;
        error_message: string | null;
        account_id: string | null;
        role: string | null;
      }>(`SELECT * FROM public.redeem_account_invitation($1, $2, $3)`, [
        tokenHash,
        userId,
        email,
      ]);
      await client.query('COMMIT');
      return res.rows[0];
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  it('enforces hardened search_path (including pg_temp last) and restricted EXECUTE grants', async () => {
    const fnRows = await adminPool.query<{ proname: string; proconfig: string[] }>(
      `SELECT proname, proconfig
       FROM pg_proc
       WHERE pronamespace = 'public'::regnamespace
         AND proname IN ('peek_account_invitation', 'redeem_account_invitation', 'redeem_invitation_new_user')`
    );
    expect(fnRows.rows).toHaveLength(3);
    for (const row of fnRows.rows) {
      expect(row.proconfig).toContain('search_path=pg_catalog, public, pg_temp');
    }

    const privs = await adminPool.query<{
      pub_peek: boolean;
      pub_redeem: boolean;
      pub_new: boolean;
      app_redeem: boolean;
      auth_redeem: boolean;
    }>(
      `SELECT
         has_function_privilege('public', 'public.peek_account_invitation(text)', 'EXECUTE') AS pub_peek,
         has_function_privilege('public', 'public.redeem_account_invitation(text, uuid, text)', 'EXECUTE') AS pub_redeem,
         has_function_privilege('public', 'public.redeem_invitation_new_user(text, text, text, text)', 'EXECUTE') AS pub_new,
         has_function_privilege('businzcalls_app', 'public.redeem_account_invitation(text, uuid, text)', 'EXECUTE') AS app_redeem,
         has_function_privilege('businzcalls_auth', 'public.redeem_account_invitation(text, uuid, text)', 'EXECUTE') AS auth_redeem`
    );
    expect(privs.rows[0]).toEqual({
      pub_peek: false,
      pub_redeem: false,
      pub_new: false,
      app_redeem: false,
      auth_redeem: true,
    });
  });

  it('rejects missing tenant context (blocks NULL-tenant RLS bypass)', async () => {
    const dest = await seedUser('dest1@test.local', 'Dest 1');
    const emp = await seedUser('emp1@test.local', 'Emp 1');
    const inv = await seedInvite(dest.acct);

    const r = await callRedeemAsApp(null, inv.hash, emp.uid, 'emp1@test.local');
    expect(r.status).toBe(401);
    expect(r.error_message).toMatch(/Missing authenticated tenant context/i);
  });

  it('rejects forged user IDs and forged emails', async () => {
    const dest = await seedUser('dest2@test.local', 'Dest 2');
    const emp = await seedUser('emp2@test.local', 'Emp 2');
    const attacker = await seedUser('attacker@test.local', 'Attacker');
    const inv = await seedInvite(dest.acct, { email: 'emp2@test.local' });

    // Attacker tries to redeem passing emp2's userId while authenticated as attacker
    const forgedUser = await callRedeemAsApp(
      { accountId: attacker.acct, userId: attacker.uid },
      inv.hash,
      emp.uid,
      'emp2@test.local'
    );
    expect(forgedUser.status).toBe(403);
    expect(forgedUser.error_message).toMatch(/user mismatch/i);

    // Attacker tries to redeem passing emp2's email while authenticated as attacker
    const forgedEmail = await callRedeemAsApp(
      { accountId: attacker.acct, userId: attacker.uid },
      inv.hash,
      attacker.uid,
      'emp2@test.local'
    );
    expect(forgedEmail.status).toBe(403);
    expect(forgedEmail.error_message).toMatch(/email mismatch/i);
  });

  it('rejects unauthorized workspace transfer when context account_id mismatches profile', async () => {
    const dest = await seedUser('dest3@test.local', 'Dest 3');
    const emp = await seedUser('emp3@test.local', 'Emp 3');
    const other = await seedUser('other3@test.local', 'Other 3');
    const inv = await seedInvite(dest.acct);

    const r = await callRedeemAsApp(
      { accountId: other.acct, userId: emp.uid },
      inv.hash,
      emp.uid,
      'emp3@test.local'
    );
    expect(r.status).toBe(403);
    expect(r.error_message).toMatch(/workspace mismatch/i);
  });

  it('populates accepted_at, redeemed_at, accepted_by_user_id, redeemed_by_user_id and does not auto-verify unverified emails', async () => {
    const dest = await seedUser('dest4@test.local', 'Dest 4');
    const emp = await seedUser('emp4@test.local', 'Emp 4');
    const inv1 = await seedInvite(dest.acct);

    const ok = await callRedeemAsApp(
      { accountId: emp.acct, userId: emp.uid },
      inv1.hash,
      emp.uid,
      'emp4@test.local'
    );
    expect(ok.status).toBe(200);
    expect(ok.account_id).toBe(dest.acct);

    const invRow1 = (
      await adminPool.query(
        `SELECT accepted_at, redeemed_at, accepted_by_user_id, redeemed_by_user_id
         FROM public.account_invitations WHERE id = $1`,
        [inv1.id]
      )
    ).rows[0];
    expect(invRow1.accepted_at).not.toBeNull();
    expect(invRow1.redeemed_at).not.toBeNull();
    expect(invRow1.accepted_by_user_id).toBe(emp.uid);
    expect(invRow1.redeemed_by_user_id).toBe(emp.uid);

    // Shareable invite via redeem_invitation_new_user must leave email_verified_at NULL
    const inv2 = await seedInvite(dest.acct, { email: null });
    const newRes = await authPool.query<{
      status: number;
      user_id: string;
    }>(`SELECT status, user_id FROM public.redeem_invitation_new_user($1, $2, $3, $4)`, [
      inv2.hash,
      'unverified-share@test.local',
      'scrypt$00$00',
      'Share User',
    ]);
    expect(newRes.rows[0].status).toBe(201);
    const uRow = (
      await adminPool.query<{ email_verified_at: string | null }>(
        `SELECT email_verified_at FROM public.users WHERE id = $1`,
        [newRes.rows[0].user_id]
      )
    ).rows[0];
    expect(uRow.email_verified_at).toBeNull();

    const invRow2 = (
      await adminPool.query(
        `SELECT accepted_at, redeemed_at, accepted_by_user_id, redeemed_by_user_id
         FROM public.account_invitations WHERE id = $1`,
        [inv2.id]
      )
    ).rows[0];
    expect(invRow2.accepted_by_user_id).toBe(newRes.rows[0].user_id);
    expect(invRow2.redeemed_by_user_id).toBe(newRes.rows[0].user_id);
  });
});
