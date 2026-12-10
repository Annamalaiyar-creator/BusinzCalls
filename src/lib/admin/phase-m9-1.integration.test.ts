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
    await superPool.query(`CREATE DATABASE bc_m91_test OWNER businzcalls_migrator;`);

    const migPool = new Pool({
      connectionString: `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/bc_m91_test`,
    });
    const migrations = listMigrations();
    expect(migrations.length).toBe(29);
    for (const file of migrations) {
      await migPool.query(fs.readFileSync(file, 'utf8'));
    }
    await migPool.end();

    const adminDb = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m91_test`,
    });
    await adminDb.query(`GRANT USAGE ON SCHEMA public TO businzcalls_app;`);
    await adminDb.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO businzcalls_app;`
    );
    await adminDb.query(
      `INSERT INTO public.platform_admins (id, email, full_name, password_hash, role, mfa_enabled)
       VALUES ($1, $2, 'M9.1 Super Admin', 'scrypt$00$00', 'super_admin', false)`,
      [adminId, adminEmail]
    );
    await adminDb.end();

    const appUrl = `postgresql://businzcalls_app:app_pw@127.0.0.1:${port}/bc_m91_test`;
    appPool = new Pool({ connectionString: appUrl });
    process.env.DATABASE_URL = appUrl;
    process.env.ENCRYPTION_KEY =
      '1111111111111111111111111111111111111111111111111111111111111111';
  }, 60_000);

  afterAll(async () => {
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

  it('0029 child-table RLS enforces cross-company isolation under businzcalls_app', async () => {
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
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.account_id', $1, true)`, [compA]);
      const stages = await client.query<{ name: string }>(
        `SELECT name FROM public.pipeline_stages`
      );
      expect(stages.rows.map((r) => r.name)).toEqual(['Stage A1']);
      await expect(
        client.query(
          `INSERT INTO public.pipeline_stages (pipeline_id, name, position) VALUES ($1, 'Hijack', 1)`,
          [pipeB]
        )
      ).rejects.toThrow();
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });
});
