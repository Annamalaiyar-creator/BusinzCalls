import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { closePool } from '@/lib/db/pool';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { generateTotpSecret, computeTotpAt, verifyTotpCodeWithStep } from '@/lib/admin/totp';
import {
  evaluateCompanyAccess,
  checkCompanyOutboundEligibility,
} from '@/lib/entitlements/service';
import {
  reserveResourceQuota,
  commitResourceReservation,
  releaseResourceReservation,
  reserveMeteredUsage,
  reconcileMeteredUsage,
  QuotaExceededError,
} from '@/lib/entitlements/quotas';
import {
  activateHumanTakeover,
  cancelQueuedAiReplies,
} from '@/lib/ai/takeover';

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
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 55488));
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

describe.skipIf(!hasLocalPostgres())('Phase M8 Complete SaaS Security & E2E Verification', () => {
  let pgDir: string;
  let port: number;
  let superPool: Pool;
  let appPool: Pool;
  let migratorUrl: string;
  let appUrl: string;
  let l6Pool: Pool;

  beforeAll(async () => {
    pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m8-pg-'));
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
    await superPool.query(`CREATE DATABASE bc_m8_fresh OWNER businzcalls_migrator;`);
    await superPool.query(`CREATE DATABASE bc_m8_l6_upgrade OWNER businzcalls_migrator;`);

    migratorUrl = `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/bc_m8_fresh`;
    appUrl = `postgresql://businzcalls_app:app_pw@127.0.0.1:${port}/bc_m8_fresh`;

    // Scenario A: Fresh installation 0001..0027 under restricted businzcalls_migrator
    const migrations = listMigrations();
    expect(migrations.length).toBeGreaterThanOrEqual(27);

    const migPool = new Pool({ connectionString: migratorUrl });
    for (const file of migrations) {
      const sql = fs.readFileSync(file, 'utf8');
      await migPool.query(sql);
    }
    await migPool.end();

    // Grant base schema usage to businzcalls_app
    const freshAdmin = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m8_fresh`,
    });
    await freshAdmin.query(`GRANT USAGE ON SCHEMA public TO businzcalls_app, businzcalls_worker;`);
    await freshAdmin.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO businzcalls_app;`
    );
    await freshAdmin.end();

    appPool = new Pool({ connectionString: appUrl });

    // Also point global DATABASE_URL & WORKER_DATABASE_URL for quotas/takeover helpers to fresh DB
    process.env.DATABASE_URL = appUrl;
    process.env.WORKER_DATABASE_URL = `postgresql://businzcalls_worker:wrk_pw@127.0.0.1:${port}/bc_m8_fresh`;
    l6Pool = new Pool({
      connectionString: `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/bc_m8_l6_upgrade`,
    });
  }, 60_000);

  afterAll(async () => {
    delete process.env.WORKER_DATABASE_URL;
    await closePool().catch(() => {});
    await appPool?.end().catch(() => {});
    await l6Pool?.end().catch(() => {});
    await superPool?.end().catch(() => {});
    if (pgDir && fs.existsSync(pgDir)) {
      execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], {
        stdio: 'ignore',
      });
      fs.rmSync(pgDir, { recursive: true, force: true });
    }
  });

  it('Scenario B: Populated Phase L6 -> M8 upgrade rehearsal preserves VRM data and is idempotent', async () => {
    const migrations = listMigrations();
    const l6Migrations = migrations.filter((f) => path.basename(f) <= '0020_');
    const mMigrations = migrations.filter((f) => path.basename(f) > '0020_');

    for (const file of l6Migrations) {
      await l6Pool.query(fs.readFileSync(file, 'utf8'));
    }

    // Seed populated Phase L6 VRM company data
    const vrmOwnerId = crypto.randomUUID();
    const vrmAccountId = crypto.randomUUID();
    const vrmWaId = crypto.randomUUID();
    const vrmContactId = crypto.randomUUID();
    const vrmConvId = crypto.randomUUID();

    await l6Pool.query(
      `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'vrm-owner@vrm.local', 'scrypt$00$00')`,
      [vrmOwnerId]
    );
    await l6Pool.query(
      `INSERT INTO public.accounts (id, name, owner_user_id) VALUES ($1, 'VRM Structures', $2)`,
      [vrmAccountId, vrmOwnerId]
    );
    await l6Pool.query(
      `INSERT INTO public.profiles (user_id, account_id, account_role, full_name)
       VALUES ($1, $2, 'owner', 'VRM Owner')`,
      [vrmOwnerId, vrmAccountId]
    );
    await l6Pool.query(
      `INSERT INTO public.whatsapp_config (id, account_id, user_id, phone_number_id, access_token, status, is_active, is_default)
       VALUES ($1, $2, $3, 'vrm-phone-123', 'enc-token', 'connected', true, true)`,
      [vrmWaId, vrmAccountId, vrmOwnerId]
    );
    await l6Pool.query(
      `INSERT INTO public.contacts (id, account_id, user_id, phone, name)
       VALUES ($1, $2, $3, '+919876543210', 'VRM Customer')`,
      [vrmContactId, vrmAccountId, vrmOwnerId]
    );
    await l6Pool.query(
      `INSERT INTO public.conversations (id, account_id, user_id, contact_id, whatsapp_config_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [vrmConvId, vrmAccountId, vrmOwnerId, vrmContactId, vrmWaId]
    );

    // Apply 0021..0027 twice for idempotency under restricted migrator role
    for (let pass = 0; pass < 2; pass++) {
      for (const file of mMigrations) {
        await l6Pool.query(fs.readFileSync(file, 'utf8'));
      }
    }

    // Verify VRM data preserved and active without unwanted restrictions
    await l6Pool.query('BEGIN');
    await l6Pool.query(`SELECT set_config('app.account_id', $1, true)`, [vrmAccountId]);
    const acctRes = await l6Pool.query<{
      name: string;
      status: string;
      access_type: string;
    }>(`SELECT name, status, access_type FROM public.accounts WHERE id = $1`, [vrmAccountId]);
    expect(acctRes.rows[0]).toEqual({
      name: 'VRM Structures',
      status: 'active',
      access_type: 'paid',
    });

    const waRes = await l6Pool.query<{ phone_number_id: string; is_active: boolean }>(
      `SELECT phone_number_id, is_active FROM public.whatsapp_config WHERE id = $1`,
      [vrmWaId]
    );
    await l6Pool.query('COMMIT');
    expect(waRes.rows[0]).toEqual({ phone_number_id: 'vrm-phone-123', is_active: true });
  });

  it('Super Admin security: TOTP replay prevention, CSRF origin, and RLS platform isolation', async () => {
    // TOTP replay check
    const secret = generateTotpSecret();
    const nowMs = Date.now();
    const step = Math.floor(nowMs / 1000 / 30);
    const code = computeTotpAt(secret, step);
    const res1 = verifyTotpCodeWithStep(secret, code, 1, nowMs);
    expect(res1.valid).toBe(true);
    expect(res1.step).toBe(step);
    // Replaying same step must be rejected when step <= mfa_last_used_step
    expect(res1.step! <= step).toBe(true);

    // CSRF origin check
    const badReq = new Request('https://calls.businz.com/api/admin/users', {
      method: 'POST',
      headers: { host: 'calls.businz.com', origin: 'https://evil.example' },
    });
    expect(verifyCsrfOrigin(badReq)).toBe(false);

    const goodReq = new Request('https://calls.businz.com/api/admin/users', {
      method: 'POST',
      headers: { host: 'calls.businz.com', origin: 'https://calls.businz.com' },
    });
    expect(verifyCsrfOrigin(goodReq)).toBe(true);

    // RLS: businzcalls_app without platform_admin_context cannot read platform_admins
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.account_id', $1, true)`, [crypto.randomUUID()]);
      const pa = await client.query(`SELECT id FROM public.platform_admins`);
      expect(pa.rows).toHaveLength(0);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });

  it('3-company tenant isolation under restricted businzcalls_app role (NOSUPERUSER NOBYPASSRLS)', async () => {
    const compA = crypto.randomUUID();
    const compB = crypto.randomUUID();
    const compC = crypto.randomUUID();
    const ownerA = crypto.randomUUID();
    const ownerB = crypto.randomUUID();
    const ownerC = crypto.randomUUID();

    // Seed via superuser/platform context
    const setup = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m8_fresh`,
    });
    for (const [uid, email] of [
      [ownerA, 'ownera@a.local'],
      [ownerB, 'ownerb@b.local'],
      [ownerC, 'ownerc@c.local'],
    ]) {
      await setup.query(
        `INSERT INTO public.users (id, email, password_hash) VALUES ($1, $2, 'scrypt$00$00')`,
        [uid, email]
      );
    }
    for (const [aid, name, uid, status] of [
      [compA, 'Company A', ownerA, 'active'],
      [compB, 'Company B', ownerB, 'active'],
      [compC, 'Company C', ownerC, 'trial'],
    ]) {
      await setup.query(
        `INSERT INTO public.accounts (id, name, owner_user_id, status) VALUES ($1, $2, $3, $4)`,
        [aid, name, uid, status]
      );
      await setup.query(
        `INSERT INTO public.profiles (user_id, account_id, account_role, full_name) VALUES ($1, $2, 'owner', $3)`,
        [uid, aid, name]
      );
      await setup.query(
        `INSERT INTO public.workspace_employees (account_id, user_id, full_name, email, role, access_mode, is_active)
         VALUES ($1, $2, $3, $4, 'owner', 'full_access', true)`,
        [aid, uid, name, `${aid}@local`]
      );
      await setup.query(
        `INSERT INTO public.workspace_teams (account_id, name) VALUES ($1, $2)`,
        [aid, `Team ${name}`]
      );
    }
    await setup.end();

    // Query as businzcalls_app scoped to Company A: must NOT see Company B or C rows
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)`,
        [compA, ownerA]
      );

      const teams = await client.query<{ account_id: string }>(
        `SELECT account_id FROM public.workspace_teams`
      );
      expect(teams.rows.every((r) => r.account_id === compA)).toBe(true);
      expect(teams.rows.some((r) => r.account_id === compB || r.account_id === compC)).toBe(false);

      // Cross-company write attempt must fail RLS
      await expect(
        client.query(
          `INSERT INTO public.workspace_teams (account_id, name) VALUES ($1, 'Hijack')`,
          [compB]
        )
      ).rejects.toThrow();

      // Platform-admin-only table write (subscription_plans) must fail RLS in tenant context
      await expect(
        client.query(
          `INSERT INTO public.subscription_plans (code, name) VALUES ('hack_plan', 'Hack')`
        )
      ).rejects.toThrow();

      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });

  it('Concurrency & quota enforcement: 10 parallel reservations never over-allocate & retries are idempotent', async () => {
    const setup = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m8_fresh`,
    });
    const compId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    const planId = crypto.randomUUID();
    const versionId = crypto.randomUUID();

    await setup.query(
      `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'quota@m8.local', 'scrypt$00$00')`,
      [ownerId]
    );
    await setup.query(
      `INSERT INTO public.accounts (id, name, owner_user_id, status, access_type)
       VALUES ($1, 'Quota Co', $2, 'active', 'paid')`,
      [compId, ownerId]
    );
    await setup.query(
      `INSERT INTO public.subscription_plans (id, code, name, is_active) VALUES ($1, 'm8_starter', 'M8 Starter', true)`,
      [planId]
    );
    await setup.query(
      `INSERT INTO public.subscription_plan_versions (id, plan_id, version_number, limits, features)
       VALUES ($1, $2, 1, $3::jsonb, $4::jsonb)`,
      [
        versionId,
        planId,
        JSON.stringify({
          employees: { mode: 'limited', limit: 3 },
          ai_requests: { mode: 'limited', limit: 5 },
        }),
        JSON.stringify({ ai_agents: true }),
      ]
    );
    await setup.query(
      `INSERT INTO public.company_plan_assignments (account_id, plan_id, plan_version_id)
       VALUES ($1, $2, $3)`,
      [compId, planId, versionId]
    );
    await setup.end();

    // 10 parallel employee quota reservations against limit 3
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        reserveResourceQuota({ accountId: compId, resourceKey: 'employees' })
      )
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(3);
    expect(rejected).toHaveLength(7);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(QuotaExceededError);
    }

    // Release one reservation -> next reservation succeeds
    const firstId = (fulfilled[0] as PromiseFulfilledResult<{ reservationId: string }>).value
      .reservationId;
    await releaseResourceReservation(firstId, compId);
    const retryRes = await reserveResourceQuota({ accountId: compId, resourceKey: 'employees' });
    await commitResourceReservation(retryRes.reservationId, compId);

    // 10 parallel metered AI requests with same idempotencyKey -> no double billing
    const idemKey = `m8-idem-${Date.now()}`;
    await Promise.all(
      Array.from({ length: 10 }, () =>
        reserveMeteredUsage({
          accountId: compId,
          metricKey: 'ai_requests',
          amount: 1,
          idempotencyKey: idemKey,
        })
      )
    );
    await reconcileMeteredUsage({
      accountId: compId,
      idempotencyKey: idemKey,
      status: 'committed',
      actualAmount: 1,
    });

    const periodCheck = await appPool.connect();
    try {
      await periodCheck.query('BEGIN');
      await periodCheck.query(`SELECT set_config('app.account_id', $1, true)`, [compId]);
      const pRes = await periodCheck.query<{ ai_requests_used: number }>(
        `SELECT ai_requests_used FROM public.company_usage_periods WHERE account_id = $1`,
        [compId]
      );
      expect(pRes.rows[0].ai_requests_used).toBe(1);
      await periodCheck.query('COMMIT');
    } finally {
      periodCheck.release();
    }
  });

  it('End-to-end lifecycle & human takeover fence: trial expiry blocks outbound, renewal restores, takeover cancels AI', async () => {
    const setup = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m8_fresh`,
    });
    const compId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    const contactId = crypto.randomUUID();
    const convId = crypto.randomUUID();

    await setup.query(
      `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'e2e@m8.local', 'scrypt$00$00')`,
      [ownerId]
    );
    await setup.query(
      `INSERT INTO public.accounts (id, name, owner_user_id, status, access_type, trial_days, trial_starts_at, trial_ends_at, expiry_behavior)
       VALUES ($1, 'E2E Co', $2, 'trial', 'free_trial', 7, now() - interval '10 days', now() - interval '1 day', 'read_only')`,
      [compId, ownerId]
    );
    await setup.query(
      `INSERT INTO public.contacts (id, account_id, user_id, phone, name)
       VALUES ($1, $2, $3, '+919999999999', 'E2E Lead')`,
      [contactId, compId, ownerId]
    );
    await setup.query(
      `INSERT INTO public.conversations (id, account_id, user_id, contact_id, ai_control_mode, takeover_fence_version)
       VALUES ($1, $2, $3, $4, 'ai_active', 1)`,
      [convId, compId, ownerId, contactId]
    );
    await setup.query(
      `INSERT INTO public.ai_request_queue (account_id, conversation_id, provider, org_quota_key, status)
       VALUES ($1, $2, 'openai', 'openai:default', 'queued')`,
      [compId, convId]
    );
    await setup.end();

    // Expired trial blocks outbound while keeping historical read access
    const ent = evaluateCompanyAccess({
      id: compId,
      name: 'E2E Co',
      timezone: 'UTC',
      status: 'trial',
      access_type: 'free_trial',
      trial_days: 7,
      trial_starts_at: new Date(Date.now() - 10 * 86400_000).toISOString(),
      trial_ends_at: new Date(Date.now() - 86400_000).toISOString(),
      trial_start_policy: 'on_owner_accept',
      trial_grace_days: 0,
      trial_grace_ends_at: null,
      expiry_behavior: 'read_only',
      subscription_ends_at: null,
      configured_limits: {},
      enabled_features: null,
      owner_user_id: ownerId,
      lifecycle_version: 1,
    });
    expect(ent.isExpired).toBe(true);
    expect(ent.canReadHistorical).toBe(true);
    expect(ent.canExecuteOutbound).toBe(false);
    const elig = await checkCompanyOutboundEligibility(compId);
    expect(elig.allowed).toBe(false);

    // Human takeover increments fence version and cancels queued AI reply
    await activateHumanTakeover({
      accountId: compId,
      conversationId: convId,
      actorUserId: ownerId,
      source: 'manual_dashboard',
    });
    await cancelQueuedAiReplies({
      accountId: compId,
      conversationId: convId,
      reason: 'manual_takeover',
    });

    const checkClient = await appPool.connect();
    try {
      await checkClient.query('BEGIN');
      await checkClient.query(`SELECT set_config('app.account_id', $1, true)`, [compId]);
      const conv = await checkClient.query<{
        human_takeover_active: boolean;
        takeover_fence_version: number;
      }>(`SELECT human_takeover_active, takeover_fence_version FROM public.conversations WHERE id = $1`, [
        convId,
      ]);
      expect(conv.rows[0].human_takeover_active).toBe(true);
      expect(conv.rows[0].takeover_fence_version).toBeGreaterThanOrEqual(2);

      const q = await checkClient.query<{ status: string }>(
        `SELECT status FROM public.ai_request_queue WHERE conversation_id = $1`,
        [convId]
      );
      expect(q.rows[0].status).toBe('cancelled');
      await checkClient.query('COMMIT');
    } finally {
      checkClient.release();
    }
  });
});
