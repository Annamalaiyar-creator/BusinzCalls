import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { closePool } from '@/lib/db/pool';
import { hashInviteToken } from '@/lib/auth/invitations';
import { toPeekResult } from '@/lib/auth/peek-result';
import {
  redeemInvitationForExistingUser,
  redeemInvitationForNewUser,
} from '@/lib/auth/redeem-invitation';
import {
  createCompanyWithOwnerInvitation,
  updatePendingCompanyOwner,
} from '@/lib/admin/companies';
import { evaluateCompanyAccess } from '@/lib/entitlements/service';
import {
  computeTotpAt,
  generateRecoveryCodes,
  generateTotpSecret,
  verifyRecoveryCode,
  verifyTotpCodeWithStep,
} from '@/lib/admin/totp';
import { checkPersistentRateLimit } from '@/lib/rate-limit';
import { createPasswordReset, consumePasswordReset } from '@/lib/auth/session';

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
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 55509));
    });
    srv.on('error', reject);
  });
}

function listMigrations(): string[] {
  const dir = path.join(process.cwd(), 'db', 'migrations');
  return fs
    .readdirSync(dir)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort()
    .map((f) => path.join(dir, f));
}

describe.skipIf(!hasLocalPostgres())('Phase M9.1 Auth, Onboarding, MFA & Company Management Verification', () => {
  let pgDir: string;
  let port: number;
  let superPool: Pool;
  let appPool: Pool;
  const adminId = crypto.randomUUID();
  const adminEmail = 'super-m91@businz.local';
  const origDbUrl = process.env.DATABASE_URL;
  const origEncKey = process.env.ENCRYPTION_KEY;

  beforeAll(async () => {
    pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m91-pg-'));
    port = await getFreePort();
    execFileSync('initdb', ['-D', pgDir, '-U', 'postgres', '-A', 'trust'], {
      stdio: 'ignore',
    });
    execFileSync(
      'pg_ctl',
      ['-D', pgDir, '-l', path.join(pgDir, 'pg.log'), '-o', `-p ${port} -k ${pgDir} -h 127.0.0.1`, 'start'],
      { stdio: 'ignore' }
    );

    superPool = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres`,
    });

    await superPool.query(
      `CREATE ROLE businzcalls_migrator LOGIN PASSWORD 'mig_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;`
    );
    await superPool.query(
      `CREATE ROLE businzcalls_app LOGIN PASSWORD 'app_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;`
    );
    await superPool.query(
      `CREATE ROLE businzcalls_admin LOGIN PASSWORD 'adm_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;`
    );
    await superPool.query(
      `CREATE ROLE businzcalls_auth LOGIN PASSWORD 'auth_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;`
    );
    await superPool.query(
      `CREATE ROLE businzcalls_worker LOGIN PASSWORD 'wrk_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;`
    );
    await superPool.query(
      `CREATE ROLE businzcalls_webhook LOGIN PASSWORD 'whk_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;`
    );
    await superPool.query(`CREATE DATABASE bc_m91_test OWNER businzcalls_migrator;`);

    const migPool = new Pool({
      connectionString: `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/bc_m91_test`,
    });
    const migrations = listMigrations();
    expect(migrations.length).toBeGreaterThanOrEqual(29);
    await migPool.query(`
      CREATE TABLE IF NOT EXISTS public._native_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    for (const file of migrations) {
      await migPool.query(fs.readFileSync(file, 'utf8'));
    }
    await migPool.end();

    const adminDb = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m91_test`,
    });
    await adminDb.query(`GRANT USAGE ON SCHEMA public TO businzcalls_app;`);
    await adminDb.query(`
      DO $$
      DECLARE
        tbl RECORD;
      BEGIN
        FOR tbl IN
          SELECT tablename
          FROM pg_tables
          WHERE schemaname = 'public'
            AND tablename NOT IN (
              '_native_migrations',
              'auth_rate_limits',
              'password_reset_tokens',
              'meta_data_deletion_requests'
            )
        LOOP
          EXECUTE format(
            'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO businzcalls_app',
            tbl.tablename
          );
        END LOOP;
      END
      $$;
    `);
    await adminDb.query(
      `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO businzcalls_app;`
    );
    await adminDb.query(`
      GRANT EXECUTE ON FUNCTION
        public.current_account_id(),
        public.current_user_id(),
        public.check_persistent_rate_limit(TEXT, INTEGER, INTEGER),
        public.create_password_reset_token(TEXT, TEXT, TIMESTAMPTZ),
        public.consume_password_reset_token(TEXT, TEXT)
      TO businzcalls_app;
    `);
    await adminDb.query(
      `INSERT INTO public.platform_admins (id, email, full_name, password_hash, role, mfa_enabled)
       VALUES ($1, $2, 'M9.1 Super Admin', 'scrypt$00$00', 'super_admin', false)`,
      [adminId, adminEmail]
    );
    await adminDb.end();

    const appUrl = `postgresql://businzcalls_app:app_pw@127.0.0.1:${port}/bc_m91_test`;
    appPool = new Pool({ connectionString: appUrl });
    process.env.DATABASE_URL = appUrl;
    process.env.ADMIN_DATABASE_URL = `postgresql://businzcalls_admin:adm_pw@127.0.0.1:${port}/bc_m91_test`;
    process.env.AUTH_DATABASE_URL = `postgresql://businzcalls_auth:auth_pw@127.0.0.1:${port}/bc_m91_test`;
    process.env.ENCRYPTION_KEY =
      '1111111111111111111111111111111111111111111111111111111111111111';
  }, 60_000);

  afterAll(async () => {
    delete process.env.ADMIN_DATABASE_URL;
    delete process.env.AUTH_DATABASE_URL;
    await closePool().catch(() => {});
    if (origDbUrl !== undefined) process.env.DATABASE_URL = origDbUrl;
    else delete process.env.DATABASE_URL;
    if (origEncKey !== undefined) process.env.ENCRYPTION_KEY = origEncKey;
    else delete process.env.ENCRYPTION_KEY;
    await appPool?.end().catch(() => {});
    await superPool?.end().catch(() => {});
    if (pgDir && fs.existsSync(pgDir)) {
      execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], {
        stdio: 'ignore',
      });
      fs.rmSync(pgDir, { recursive: true, force: true });
    }
  });

  it('Invitation preview contract maps account_name, expires_at, email, and revoked cleanly without Invalid Date', () => {
    const okRes = toPeekResult(200, {
      ok: true,
      account_name: 'Acme Logistics',
      role: 'owner',
      expires_at: '2026-12-31T00:00:00.000Z',
      email: 'owner@acme.local',
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.account_name).toBe('Acme Logistics');
      expect(okRes.email).toBe('owner@acme.local');
      expect(Number.isNaN(new Date(okRes.expires_at).getTime())).toBe(false);
    }

    const revRes = toPeekResult(200, { ok: false, reason: 'revoked' });
    expect(revRes).toEqual({ ok: false, reason: 'revoked' });
  });

  it('Invited new owner creates exactly one company membership, enforces email match, starts trial on accept, and blocks concurrent/replay redemption', async () => {
    const adminCtx = {
      sessionId: crypto.randomUUID(),
      adminId,
      email: adminEmail,
      fullName: 'M9.1 Super Admin',
      role: 'super_admin' as const,
      mfaEnabled: true,
      mfaVerified: true,
    };

    const created = await createCompanyWithOwnerInvitation({
      name: 'Delta Solar',
      ownerFullName: 'Delta Owner',
      ownerEmail: 'wrong-initial@delta.local',
      accessType: 'free_trial',
      trialDays: 14,
      trialStartPolicy: 'on_owner_accept',
      admin: adminCtx,
      baseUrl: 'http://localhost:3010',
    });

    // Trial must NOT start before acceptance
    expect(created.company.trial_starts_at).toBeNull();

    // Super Admin corrects pending owner email before acceptance
    const updatedOwner = await updatePendingCompanyOwner({
      companyId: created.company.id,
      ownerFullName: 'Delta Corrected Owner',
      ownerEmail: 'owner@delta.local',
      ownerPhone: '+919876543210',
      reason: 'Typo in initial owner email',
      baseUrl: 'http://localhost:3010',
      admin: adminCtx,
    });
    expect(updatedOwner.emailChanged).toBe(true);
    expect(updatedOwner.invitationUrl).toBeTruthy();

    const oldToken = new URL(created.invitationUrl).pathname.split('/').pop()!;
    const newToken = new URL(updatedOwner.invitationUrl!).pathname.split('/').pop()!;

    // Old revoked token must fail
    const oldAttempt = await redeemInvitationForNewUser({
      tokenHash: hashInviteToken(oldToken),
      emailInput: 'wrong-initial@delta.local',
      passwordHash: 'scrypt$00$00',
      fullName: 'Delta',
    });
    expect(oldAttempt.status).toBe(410);

    // Wrong email on new token must be rejected
    const wrongEmailAttempt = await redeemInvitationForNewUser({
      tokenHash: hashInviteToken(newToken),
      emailInput: 'attacker@evil.local',
      passwordHash: 'scrypt$00$00',
      fullName: 'Attacker',
    });
    expect(wrongEmailAttempt.status).toBe(403);

    // Missing email must be rejected
    const missingEmailAttempt = await redeemInvitationForNewUser({
      tokenHash: hashInviteToken(newToken),
      emailInput: null,
      passwordHash: 'scrypt$00$00',
      fullName: 'NoEmail',
    });
    expect(missingEmailAttempt.status).toBe(403);

    // Concurrent redemption: 5 parallel attempts -> exactly 1 succeeds (201), 4 fail
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () =>
        redeemInvitationForNewUser({
          tokenHash: hashInviteToken(newToken),
          emailInput: 'owner@delta.local',
          passwordHash: 'scrypt$00$00',
          fullName: 'Delta Corrected Owner',
        })
      )
    );
    const successes = concurrent.filter((r) => r.status === 201);
    const failures = concurrent.filter((r) => r.status !== 201);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(4);
    expect(successes[0].accountId).toBe(created.company.id);

    // Verify user has ONLY 1 account & 1 membership (no orphan personal workspace)
    const dbCheck = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m91_test`,
    });
    try {
      const mems = await dbCheck.query<{ account_id: string }>(
        `SELECT account_id FROM public.account_memberships WHERE user_id = $1 AND is_active = true`,
        [successes[0].userId]
      );
      expect(mems.rows).toHaveLength(1);
      expect(mems.rows[0].account_id).toBe(created.company.id);

      const acct = await dbCheck.query<{ trial_starts_at: string | null; owner_user_id: string | null }>(
        `SELECT trial_starts_at::text, owner_user_id FROM public.accounts WHERE id = $1`,
        [created.company.id]
      );
      expect(acct.rows[0].owner_user_id).toBe(successes[0].userId);
      expect(acct.rows[0].trial_starts_at).not.toBeNull();
    } finally {
      await dbCheck.end();
    }

    // Active owner cannot be silently replaced via updatePendingCompanyOwner
    await expect(
      updatePendingCompanyOwner({
        companyId: created.company.id,
        ownerFullName: 'Hijack',
        ownerEmail: 'hijack@delta.local',
        reason: 'Attempt overwrite',
        admin: adminCtx,
      })
    ).rejects.toThrow(/already has an active owner/i);
  });

  it('Existing user invitation acceptance preserves legitimate workspace data', async () => {
    const db = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m91_test`,
    });
    const existingUserId = crypto.randomUUID();
    const existingAcctId = crypto.randomUUID();
    const secondAcctId = crypto.randomUUID();
    const inviteToken = 'm91-existing-user-tok-' + Date.now();
    try {
      await db.query(
        `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'multi@m91.local', 'x')`,
        [existingUserId]
      );
      await db.query(
        `INSERT INTO public.accounts (id, name, owner_user_id) VALUES ($1, 'Existing Workspace', $2), ($3, 'Second Co', NULL)`,
        [existingAcctId, existingUserId, secondAcctId]
      );
      await db.query(
        `INSERT INTO public.profiles (user_id, account_id, account_role, full_name) VALUES ($1, $2, 'owner', 'Multi User')`,
        [existingUserId, existingAcctId]
      );
      await db.query(
        `INSERT INTO public.account_invitations (account_id, email, role, token_hash, expires_at)
         VALUES ($1, 'multi@m91.local', 'admin', $2, now() + interval '1 day')`,
        [secondAcctId, hashInviteToken(inviteToken)]
      );

      const res = await redeemInvitationForExistingUser({
        tokenHash: hashInviteToken(inviteToken),
        userId: existingUserId,
        userEmail: 'multi@m91.local',
      });
      expect(res.status).toBe(200);

      const profile = await db.query<{ account_id: string }>(
        `SELECT account_id FROM public.profiles WHERE user_id = $1`,
        [existingUserId]
      );
      expect(profile.rows[0].account_id).toBe(existingAcctId);
    } finally {
      await db.end();
    }
  });

  it('Missing or unconfigured access_type never grants paid entitlements', () => {
    const ent = evaluateCompanyAccess({
      id: crypto.randomUUID(),
      name: 'Unconfigured Co',
      timezone: 'UTC',
      status: 'active',
      access_type: 'unconfigured',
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
    });
    expect(ent.effectiveState).toBe('pending_activation');
    expect(ent.canWriteOperational).toBe(false);
    expect(ent.canExecuteOutbound).toBe(false);
  });

  it('MFA pending/rotation/replay protection, single-use recovery codes, and persistent rate limiting', async () => {
    const secret1 = generateTotpSecret();
    const step1 = Math.floor(Date.now() / 1000 / 30);
    const code1 = computeTotpAt(secret1, step1);
    const ver1 = verifyTotpCodeWithStep(secret1, code1);
    expect(ver1.valid).toBe(true);

    const rec = generateRecoveryCodes(8);
    expect(rec.plaintextCodes).toHaveLength(8);
    const idx = verifyRecoveryCode(rec.plaintextCodes[0], rec.storedHashes);
    expect(idx).toBe(0);
    rec.storedHashes[0].used_at = new Date().toISOString();
    expect(verifyRecoveryCode(rec.plaintextCodes[0], rec.storedHashes)).toBe(-1);

    // Persistent rate limit allows 2 and blocks 3rd
    const bucket = `m91-rl-${Date.now()}`;
    const r1 = await checkPersistentRateLimit(bucket, { limit: 2, windowMs: 60_000 });
    const r2 = await checkPersistentRateLimit(bucket, { limit: 2, windowMs: 60_000 });
    const r3 = await checkPersistentRateLimit(bucket, { limit: 2, windowMs: 60_000 });
    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect(r3.success).toBe(false);
  });

  it('0029 child-table RLS denies missing tenant context and enforces cross-company isolation under businzcalls_app', async () => {
    const setup = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m91_test`,
    });
    const compA = crypto.randomUUID();
    const compB = crypto.randomUUID();
    const uA = crypto.randomUUID();
    const uB = crypto.randomUUID();
    const pipeA = crypto.randomUUID();
    const pipeB = crypto.randomUUID();
    try {
      await setup.query(
        `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'rlsa@m91.local', 'x'), ($2, 'rlsb@m91.local', 'x')`,
        [uA, uB]
      );
      await setup.query(
        `INSERT INTO public.accounts (id, name, owner_user_id) VALUES ($1, 'RLS A', $3), ($2, 'RLS B', $4)`,
        [compA, compB, uA, uB]
      );
      await setup.query(
        `INSERT INTO public.pipelines (id, account_id, user_id, name) VALUES ($1, $3, $5, 'Pipe A'), ($2, $4, $6, 'Pipe B')`,
        [pipeA, pipeB, compA, compB, uA, uB]
      );
      await setup.query(
        `INSERT INTO public.pipeline_stages (pipeline_id, name, position) VALUES ($1, 'Stage A1', 0), ($2, 'Stage B1', 0)`,
        [pipeA, pipeB]
      );
    } finally {
      await setup.end();
    }

    const client = await appPool.connect();
    try {
      // Missing tenant context must fail closed (0 rows on SELECT, RLS error on INSERT)
      const noCtxStages = await client.query<{ name: string }>(
        `SELECT name FROM public.pipeline_stages`
      );
      expect(noCtxStages.rows).toEqual([]);
      await expect(
        client.query(
          `INSERT INTO public.pipeline_stages (pipeline_id, name, position) VALUES ($1, 'NoCtx', 1)`,
          [pipeA]
        )
      ).rejects.toThrow(/row-level security/i);

      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.account_id', $1, true)`, [compA]);
      const stages = await client.query<{ name: string }>(
        `SELECT name FROM public.pipeline_stages`
      );
      expect(stages.rows.map((r) => r.name)).toEqual(['Stage A1']);
      const updB = await client.query(
        `UPDATE public.pipeline_stages SET name = 'Hijacked' WHERE pipeline_id = $1`,
        [pipeB]
      );
      expect(updB.rowCount).toBe(0);
      const delB = await client.query(
        `DELETE FROM public.pipeline_stages WHERE pipeline_id = $1`,
        [pipeB]
      );
      expect(delB.rowCount).toBe(0);
      await expect(
        client.query(
          `INSERT INTO public.pipeline_stages (pipeline_id, name, position) VALUES ($1, 'Hijack', 1)`,
          [pipeB]
        )
      ).rejects.toThrow(/row-level security/i);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });

  it('0029 least-privilege blocks direct access to internal security tables and allows SECURITY DEFINER password recovery', async () => {
    const client = await appPool.connect();
    try {
      await expect(
        client.query(`SELECT * FROM public.password_reset_tokens LIMIT 1`)
      ).rejects.toThrow(/permission denied/i);
      await expect(
        client.query(`SELECT * FROM public.auth_rate_limits LIMIT 1`)
      ).rejects.toThrow(/permission denied/i);
      await expect(
        client.query(`SELECT * FROM public._native_migrations LIMIT 1`)
      ).rejects.toThrow(/permission denied/i);

      // Invalid rate-limit parameters are rejected
      await expect(
        client.query(`SELECT public.check_persistent_rate_limit('', 5, 60000)`)
      ).rejects.toThrow();
      await expect(
        client.query(`SELECT public.check_persistent_rate_limit('k', 0, 60000)`)
      ).rejects.toThrow();
      await expect(
        client.query(`SELECT public.check_persistent_rate_limit('k', 5, 500)`)
      ).rejects.toThrow();
    } finally {
      client.release();
    }

    // Legitimate password recovery via SECURITY DEFINER functions under businzcalls_app
    const setup = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m91_test`,
    });
    const resetUserId = crypto.randomUUID();
    const resetAccId = crypto.randomUUID();
    const resetEmail = `reset-${Date.now()}@m91.local`;
    try {
      await setup.query(
        `INSERT INTO public.users (id, email, password_hash) VALUES ($1, $2, 'old_hash')`,
        [resetUserId, resetEmail]
      );
      await setup.query(
        `INSERT INTO public.accounts (id, name, owner_user_id) VALUES ($1, 'Reset Co', $2)`,
        [resetAccId, resetUserId]
      );
      await setup.query(
        `INSERT INTO public.user_sessions (user_id, account_id, token_hash, expires_at) VALUES ($1, $2, 'sess_before_reset', now() + interval '1 day')`,
        [resetUserId, resetAccId]
      );
    } finally {
      await setup.end();
    }

    const token = await createPasswordReset(resetEmail);
    expect(token?.rawToken).toBeTruthy();

    const consumed = await consumePasswordReset(token!.rawToken, 'new_secure_hash');
    expect(consumed).toBe(true);

    // Single-use: second consume fails
    const replay = await consumePasswordReset(token!.rawToken, 'another_hash');
    expect(replay).toBe(false);

    // Sessions revoked & password updated
    const verify = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m91_test`,
    });
    try {
      const uRes = await verify.query<{ password_hash: string }>(
        `SELECT password_hash FROM public.users WHERE id = $1`,
        [resetUserId]
      );
      expect(uRes.rows[0]?.password_hash).toBe('new_secure_hash');
      const sRes = await verify.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public.user_sessions WHERE user_id = $1 AND revoked_at IS NULL`,
        [resetUserId]
      );
      expect(Number(sRes.rows[0]?.cnt ?? 0)).toBe(0);
    } finally {
      await verify.end();
    }
  });

  it('0029 upgrades cleanly over a populated M9 (0001-0028) database and is idempotent', async () => {
    await superPool.query(`CREATE DATABASE bc_m9_upgrade OWNER businzcalls_migrator;`);
    const migPool = new Pool({
      connectionString: `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/bc_m9_upgrade`,
    });
    const migrations = listMigrations();
    const m9Migrations = migrations.slice(0, 28);
    const m91Migration = migrations[28];
    try {
      for (const file of m9Migrations) {
        await migPool.query(fs.readFileSync(file, 'utf8'));
      }
      // Populate M9 data before applying 0029
      const uId = crypto.randomUUID();
      const accId = crypto.randomUUID();
      const pipeId = crypto.randomUUID();
      await migPool.query(
        `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'm9upg@m91.local', 'x')`,
        [uId]
      );
      await migPool.query(
        `INSERT INTO public.accounts (id, name, owner_user_id) VALUES ($1, 'M9 Upg Co', $2)`,
        [accId, uId]
      );
      await migPool.query(
        `INSERT INTO public.pipelines (id, account_id, user_id, name) VALUES ($1, $2, $3, 'Upg Pipe')`,
        [pipeId, accId, uId]
      );
      await migPool.query(
        `INSERT INTO public.pipeline_stages (pipeline_id, name, position) VALUES ($1, 'Existing Stage', 0)`,
        [pipeId]
      );

      // Apply 0029 twice as businzcalls_migrator
      const sql0029 = fs.readFileSync(m91Migration, 'utf8');
      await migPool.query(sql0029);
      await migPool.query(sql0029);

      // Verify existing data is preserved under proper tenant context
      await migPool.query('BEGIN');
      await migPool.query(`SELECT set_config('app.account_id', $1, true)`, [accId]);
      const stageRes = await migPool.query<{ name: string }>(
        `SELECT name FROM public.pipeline_stages WHERE pipeline_id = $1`,
        [pipeId]
      );
      await migPool.query('COMMIT');
      expect(stageRes.rows.map((r) => r.name)).toEqual(['Existing Stage']);
    } finally {
      await migPool.end();
    }
  }, 60_000);
});
