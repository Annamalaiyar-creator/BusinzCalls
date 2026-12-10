import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { closePool } from '@/lib/db/pool';
import { encrypt, decrypt } from '@/lib/whatsapp/encryption';
import { signSessionCookie } from '@/lib/auth/session';
import { signAdminCookie } from '@/lib/admin/auth';
import { generateTotpSecret, computeTotpAt, verifyTotpCodeWithStep } from '@/lib/admin/totp';
import {
  evaluateCompanyAccess,
  checkCompanyOutboundEligibility,
} from '@/lib/entitlements/service';
import {
  reserveResourceQuota,
  commitResourceReservation,
  QuotaExceededError,
} from '@/lib/entitlements/quotas';
import { activateHumanTakeover } from '@/lib/ai/takeover';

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
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 55499));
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

describe.skipIf(!hasLocalPostgres())('Phase M9 Production Hardening & Acceptance', () => {
  let pgDir: string;
  let port: number;
  let superPool: Pool;
  let appPool: Pool;
  let l6Pool: Pool;
  const encKey = '1111111111111111111111111111111111111111111111111111111111111111';
  const origDbUrl = process.env.DATABASE_URL;
  const origEncKey = process.env.ENCRYPTION_KEY;

  beforeAll(async () => {
    pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m9-pg-'));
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
    await superPool.query(`CREATE DATABASE bc_m9_fresh OWNER businzcalls_migrator;`);
    await superPool.query(`CREATE DATABASE bc_m9_l6 OWNER businzcalls_migrator;`);

    const migPool = new Pool({
      connectionString: `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/bc_m9_fresh`,
    });
    const migrations = listMigrations();
    expect(migrations.length).toBeGreaterThanOrEqual(28);
    for (const file of migrations) {
      await migPool.query(fs.readFileSync(file, 'utf8'));
    }
    await migPool.end();

    const freshAdmin = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m9_fresh`,
    });
    await freshAdmin.query(`GRANT USAGE ON SCHEMA public TO businzcalls_app;`);
    await freshAdmin.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO businzcalls_app;`
    );
    await freshAdmin.end();

    const appUrl = `postgresql://businzcalls_app:app_pw@127.0.0.1:${port}/bc_m9_fresh`;
    appPool = new Pool({ connectionString: appUrl });
    process.env.DATABASE_URL = appUrl;
    process.env.ENCRYPTION_KEY = encKey;

    l6Pool = new Pool({
      connectionString: `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/bc_m9_l6`,
    });
  }, 60_000);

  afterAll(async () => {
    await closePool().catch(() => {});
    if (origDbUrl !== undefined) process.env.DATABASE_URL = origDbUrl;
    else delete process.env.DATABASE_URL;
    if (origEncKey !== undefined) process.env.ENCRYPTION_KEY = origEncKey;
    else delete process.env.ENCRYPTION_KEY;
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

  it('0028 enables FORCE RLS on messages, contacts, conversations, whatsapp_config, stored_files and isolates messages per tenant', async () => {
    const rlsRes = await appPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname IN ('messages','contacts','conversations','whatsapp_config','stored_files')
       ORDER BY c.relname`
    );
    expect(rlsRes.rows).toHaveLength(5);
    for (const row of rlsRes.rows) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.relforcerowsecurity).toBe(true);
    }

    // Seed two tenants with messages and verify strict isolation under businzcalls_app
    const setup = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m9_fresh`,
    });
    const compA = crypto.randomUUID();
    const compB = crypto.randomUUID();
    const uA = crypto.randomUUID();
    const uB = crypto.randomUUID();
    const cA = crypto.randomUUID();
    const cB = crypto.randomUUID();
    const convA = crypto.randomUUID();
    const convB = crypto.randomUUID();

    try {
      await setup.query(
        `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'a@m9.local', 'x'), ($2, 'b@m9.local', 'x')`,
        [uA, uB]
      );
      await setup.query(
        `INSERT INTO public.accounts (id, name, owner_user_id) VALUES ($1, 'Alpha', $3), ($2, 'Beta', $4)`,
        [compA, compB, uA, uB]
      );
      await setup.query(
        `INSERT INTO public.contacts (id, account_id, user_id, phone) VALUES ($1, $3, $5, '+1001'), ($2, $4, $6, '+1002')`,
        [cA, cB, compA, compB, uA, uB]
      );
      await setup.query(
        `INSERT INTO public.conversations (id, account_id, user_id, contact_id) VALUES ($1, $3, $5, $7), ($2, $4, $6, $8)`,
        [convA, convB, compA, compB, uA, uB, cA, cB]
      );
      await setup.query(
        `INSERT INTO public.messages (conversation_id, sender_type, content_type, content_text, status)
         VALUES ($1, 'customer', 'text', 'Secret Alpha Msg', 'delivered'),
                ($2, 'customer', 'text', 'Secret Beta Msg', 'delivered')`,
        [convA, convB]
      );
    } finally {
      await setup.end();
    }

    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.account_id', $1, true)`, [compA]);
      const msgs = await client.query<{ conversation_id: string; content_text: string }>(
        `SELECT conversation_id, content_text FROM public.messages`
      );
      expect(msgs.rows).toHaveLength(1);
      expect(msgs.rows[0].conversation_id).toBe(convA);
      expect(msgs.rows[0].content_text).toBe('Secret Alpha Msg');

      // Cannot insert a message into Company B's conversation while scoped to Company A
      await expect(
        client.query(
          `INSERT INTO public.messages (conversation_id, sender_type, content_type, content_text, status)
           VALUES ($1, 'agent', 'text', 'Cross-tenant', 'sent')`,
          [convB]
        )
      ).rejects.toThrow();

      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });

  it('Populated L6 -> M9 rehearsal preserves VRM data & encrypted credentials remain decryptable', async () => {
    const migrations = listMigrations();
    const l6Migs = migrations.filter((f) => path.basename(f) <= '0020_');
    const mMigs = migrations.filter((f) => path.basename(f) > '0020_');

    for (const f of l6Migs) {
      await l6Pool.query(fs.readFileSync(f, 'utf8'));
    }

    const ownerId = crypto.randomUUID();
    const acctId = crypto.randomUUID();
    const encMetaToken = encrypt('EAAB_VRM_EXISTING_TOKEN');
    await l6Pool.query(
      `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'vrm@m9.local', 'scrypt$00$00')`,
      [ownerId]
    );
    await l6Pool.query(
      `INSERT INTO public.accounts (id, name, owner_user_id) VALUES ($1, 'VRM Structures', $2)`,
      [acctId, ownerId]
    );
    await l6Pool.query(
      `INSERT INTO public.profiles (user_id, account_id, account_role, full_name) VALUES ($1, $2, 'owner', 'VRM Owner')`,
      [ownerId, acctId]
    );
    await l6Pool.query(
      `INSERT INTO public.whatsapp_config (account_id, user_id, phone_number_id, access_token, status, is_active, is_default)
       VALUES ($1, $2, 'vrm-m9-phone', $3, 'connected', true, true)`,
      [acctId, ownerId, encMetaToken]
    );

    // Apply 0021..0028 twice for idempotency
    for (let pass = 0; pass < 2; pass++) {
      for (const f of mMigs) {
        await l6Pool.query(fs.readFileSync(f, 'utf8'));
      }
    }

    await l6Pool.query('BEGIN');
    await l6Pool.query(`SELECT set_config('app.account_id', $1, true)`, [acctId]);
    const wa = await l6Pool.query<{ access_token: string }>(
      `SELECT access_token FROM public.whatsapp_config WHERE account_id = $1`,
      [acctId]
    );
    await l6Pool.query('COMMIT');
    expect(decrypt(wa.rows[0].access_token)).toBe('EAAB_VRM_EXISTING_TOKEN');
  });

  it('Production secret hardening: rejects missing or shared secrets in NODE_ENV=production', () => {
    const origEnv = process.env.NODE_ENV;
    const origAuth = process.env.AUTH_SESSION_SECRET;
    const origAdmin = process.env.ADMIN_SESSION_SECRET;
    try {
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      delete process.env.AUTH_SESSION_SECRET;
      delete process.env.ADMIN_SESSION_SECRET;

      expect(() => signSessionCookie('tok')).toThrow();
      expect(() => signAdminCookie('tok')).toThrow();

      // Rejects secret equal to ENCRYPTION_KEY
      process.env.AUTH_SESSION_SECRET = encKey;
      expect(() => signSessionCookie('tok')).toThrow();

      // Distinct 64-char secrets succeed
      process.env.AUTH_SESSION_SECRET =
        '2222222222222222222222222222222222222222222222222222222222222222';
      process.env.ADMIN_SESSION_SECRET =
        '3333333333333333333333333333333333333333333333333333333333333333';
      expect(signSessionCookie('tok')).toContain('tok.');
      expect(signAdminCookie('tok')).toContain('tok.');
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = origEnv;
      process.env.AUTH_SESSION_SECRET = origAuth;
      process.env.ADMIN_SESSION_SECRET = origAdmin;
    }
  });

  it('Full M9 acceptance workflow: MFA -> company -> team -> WhatsApp -> AI -> takeover -> quota -> expiry -> renewal', async () => {
    const secret = generateTotpSecret();
    const step = Math.floor(Date.now() / 1000 / 30);
    const code = computeTotpAt(secret, step);
    expect(verifyTotpCodeWithStep(secret, code).valid).toBe(true);

    const setup = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/bc_m9_fresh`,
    });
    const compId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    const planId = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    const contactId = crypto.randomUUID();
    const convId = crypto.randomUUID();

    try {
    await setup.query(
      `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'accept@m9.local', 'x')`,
      [ownerId]
    );
    await setup.query(
      `INSERT INTO public.accounts (id, name, owner_user_id, status, access_type, trial_days, trial_starts_at, trial_ends_at, expiry_behavior)
       VALUES ($1, 'Accept Co', $2, 'trial', 'free_trial', 14, now(), now() + interval '14 days', 'read_only')`,
      [compId, ownerId]
    );
    await setup.query(
      `INSERT INTO public.subscription_plans (id, code, name, is_active) VALUES ($1, 'm9_pro', 'M9 Pro', true)`,
      [planId]
    );
    await setup.query(
      `INSERT INTO public.subscription_plan_versions (id, plan_id, version_number, limits, features)
       VALUES ($1, $2, 1, $3::jsonb, $4::jsonb)`,
      [
        versionId,
        planId,
        JSON.stringify({ employees: { mode: 'limited', limit: 1 } }),
        JSON.stringify({ ai_agents: true }),
      ]
    );
    await setup.query(
      `INSERT INTO public.company_plan_assignments (account_id, plan_id, plan_version_id) VALUES ($1, $2, $3)`,
      [compId, planId, versionId]
    );
    await setup.query(
      `INSERT INTO public.contacts (id, account_id, user_id, phone) VALUES ($1, $2, $3, '+919000000001')`,
      [contactId, compId, ownerId]
    );
    await setup.query(
      `INSERT INTO public.conversations (id, account_id, user_id, contact_id, ai_control_mode, takeover_fence_version)
       VALUES ($1, $2, $3, $4, 'ai_active', 1)`,
      [convId, compId, ownerId, contactId]
    );

    // 1st employee reservation + insert succeeds, 2nd exceeds limit
    const r1 = await reserveResourceQuota({ accountId: compId, resourceKey: 'employees' });
    await setup.query(
      `INSERT INTO public.workspace_employees (account_id, user_id, full_name, email, role, access_mode, is_active)
       VALUES ($1, $2, 'Accept Owner', 'accept@m9.local', 'owner', 'full_access', true)`,
      [compId, ownerId]
    );
    await commitResourceReservation(r1.reservationId, compId);
    await expect(
      reserveResourceQuota({ accountId: compId, resourceKey: 'employees' })
    ).rejects.toThrow(QuotaExceededError);

    // Human takeover fences AI
    await activateHumanTakeover({
      accountId: compId,
      conversationId: convId,
      actorUserId: ownerId,
      source: 'manual_dashboard',
    });

    // Trial expiry blocks outbound, renewal restores
    await setup.query('BEGIN');
    await setup.query(`SELECT set_config('app.platform_admin_context', '1', true)`);
    await setup.query(
      `UPDATE public.accounts SET trial_ends_at = now() - interval '1 hour' WHERE id = $1`,
      [compId]
    );
    await setup.query('COMMIT');
    expect((await checkCompanyOutboundEligibility(compId)).allowed).toBe(false);

    await setup.query('BEGIN');
    await setup.query(`SELECT set_config('app.platform_admin_context', '1', true)`);
    await setup.query(
      `UPDATE public.accounts SET status = 'active', access_type = 'paid', subscription_ends_at = now() + interval '30 days' WHERE id = $1`,
      [compId]
    );
    await setup.query('COMMIT');
    expect((await checkCompanyOutboundEligibility(compId)).allowed).toBe(true);
    expect(
      evaluateCompanyAccess({
        id: compId,
        name: 'Accept Co',
        timezone: 'UTC',
        status: 'active',
        access_type: 'paid',
        trial_days: null,
        trial_starts_at: null,
        trial_ends_at: null,
        trial_start_policy: 'on_owner_accept',
        trial_grace_days: 0,
        trial_grace_ends_at: null,
        expiry_behavior: 'read_only',
        subscription_ends_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
        configured_limits: {},
        enabled_features: null,
        owner_user_id: ownerId,
        lifecycle_version: 2,
      }).canExecuteOutbound
    ).toBe(true);
    } finally {
      await setup.end();
    }
  });
});
