import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { closePool, withTenantTransaction } from '@/lib/db/pool';
import { runNativeMigrations } from '@/lib/db/migrate';
import {
  executeManagedAiRequest,
  processAiAccountingOutboxBatch,
  tryReservePersistentQuota,
} from '@/lib/ai/request-manager';

const authMock = vi.hoisted(() => ({
  ctx: null as { userId: string; accountId: string; role: string } | null,
}));

vi.mock('@/lib/auth/account', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/lib/auth/account')>();
  return {
    ...mod,
    requireRole: vi.fn(async () => {
      if (!authMock.ctx) {
        const err = new Error('Unauthorized') as Error & { status?: number };
        err.status = 401;
        throw err;
      }
      return authMock.ctx;
    }),
  };
});

vi.mock('@/lib/entitlements/service', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/lib/entitlements/service')>();
  return {
    ...mod,
    assertCompanyOperationalWrite: vi.fn(async () => undefined),
  };
});

import { POST as transferOwnershipPOST } from '@/app/api/account/transfer-ownership/route';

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
      if (addr && typeof addr === 'object') {
        const p = addr.port;
        srv.close(() => resolve(p));
      } else {
        reject(new Error('Could not bind free port'));
      }
    });
    srv.on('error', reject);
  });
}

describe.skipIf(!hasLocalPostgres())(
  'Phase M9.2.3 Final Acceptance Gap Closure (Outbox + Fault Injection + Real Transfer Route)',
  () => {
    let pgDir = '';
    let port = 0;
    let superPool: Pool;
    const origEnv = {
      DATABASE_URL: process.env.DATABASE_URL,
      ADMIN_DATABASE_URL: process.env.ADMIN_DATABASE_URL,
      AUTH_DATABASE_URL: process.env.AUTH_DATABASE_URL,
      WORKER_DATABASE_URL: process.env.WORKER_DATABASE_URL,
      WEBHOOK_DATABASE_URL: process.env.WEBHOOK_DATABASE_URL,
      REQUIRE_SEPARATE_DB_ROLES: process.env.REQUIRE_SEPARATE_DB_ROLES,
      EXPECTED_DATABASE_NAME: process.env.EXPECTED_DATABASE_NAME,
    };

    const dbName = 'bc_m923_closure';
    const suUrl = (db = dbName) => `postgresql://postgres:pg_su_pw@127.0.0.1:${port}/${db}`;
    const migUrl = (db = dbName) =>
      `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/${db}`;

    const compA = crypto.randomUUID();
    const compB = crypto.randomUUID();
    const ownerA = crypto.randomUUID();
    const ownerB = crypto.randomUUID();
    const adminA = crypto.randomUUID();
    const memberA = crypto.randomUUID();

    beforeAll(async () => {
      await closePool().catch(() => {});
      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m923c-pg-'));
      port = await getFreePort();
      const pwFile = `${pgDir}.pw`;
      fs.writeFileSync(pwFile, 'pg_su_pw\n', { mode: 0o600 });
      try {
        execFileSync(
          'initdb',
          ['-D', pgDir, '-U', 'postgres', '-A', 'scram-sha-256', `--pwfile=${pwFile}`, '--encoding=UTF8'],
          { stdio: 'ignore' }
        );
      } finally {
        if (fs.existsSync(pwFile)) fs.unlinkSync(pwFile);
      }
      execFileSync(
        'pg_ctl',
        ['-D', pgDir, '-o', `-p ${port} -k ${pgDir}`, '-l', path.join(pgDir, 'pg.log'), 'start'],
        { stdio: 'ignore' }
      );

      superPool = new Pool({ connectionString: suUrl('postgres') });
      await superPool.query(`
        CREATE ROLE businzcalls_migrator LOGIN PASSWORD 'mig_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
        CREATE ROLE businzcalls_app LOGIN PASSWORD 'app_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
        CREATE ROLE businzcalls_admin LOGIN PASSWORD 'adm_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
        CREATE ROLE businzcalls_auth LOGIN PASSWORD 'auth_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
        CREATE ROLE businzcalls_worker LOGIN PASSWORD 'wrk_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
        CREATE ROLE businzcalls_webhook LOGIN PASSWORD 'whk_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
      `);

      // Upgrade rehearsal: 0001–0034 -> 0035 -> repeat
      const m34Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m34-src-'));
      try {
        const allDir = path.join(process.cwd(), 'db', 'migrations');
        for (const f of fs.readdirSync(allDir).filter((x) => x.endsWith('.sql')).sort()) {
          if (f <= '0034_z') fs.copyFileSync(path.join(allDir, f), path.join(m34Dir, f));
        }
        await superPool.query(`CREATE DATABASE ${dbName} OWNER businzcalls_migrator;`);
        const base = await runNativeMigrations({
          connectionString: migUrl(dbName),
          migrationsDir: m34Dir,
          expectedDatabase: dbName,
        });
        expect(base.applied.length).toBe(34);
        const upg = await runNativeMigrations({
          connectionString: migUrl(dbName),
          expectedDatabase: dbName,
        });
        expect(upg.applied).toEqual(['0035_m9_2_3_application_acceptance.sql']);
        expect(upg.skipped.length).toBe(34);
        const rep = await runNativeMigrations({
          connectionString: migUrl(dbName),
          expectedDatabase: dbName,
        });
        expect(rep.applied.length).toBe(0);
        expect(rep.skipped.length).toBe(35);
      } finally {
        fs.rmSync(m34Dir, { recursive: true, force: true });
      }

      process.env.DATABASE_URL = `postgresql://businzcalls_app:app_pw@127.0.0.1:${port}/${dbName}`;
      process.env.ADMIN_DATABASE_URL = `postgresql://businzcalls_admin:adm_pw@127.0.0.1:${port}/${dbName}`;
      process.env.AUTH_DATABASE_URL = `postgresql://businzcalls_auth:auth_pw@127.0.0.1:${port}/${dbName}`;
      process.env.WORKER_DATABASE_URL = `postgresql://businzcalls_worker:wrk_pw@127.0.0.1:${port}/${dbName}`;
      process.env.WEBHOOK_DATABASE_URL = `postgresql://businzcalls_webhook:whk_pw@127.0.0.1:${port}/${dbName}`;
      process.env.REQUIRE_SEPARATE_DB_ROLES = 'true';
      process.env.EXPECTED_DATABASE_NAME = dbName;

      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        await dbPool.query(`
          GRANT USAGE ON SCHEMA public TO businzcalls_app;
          GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
            public.accounts, public.account_memberships, public.profiles,
            public.workspace_employees, public.ai_agents, public.quick_replies
          TO businzcalls_app;
        `);
        await dbPool.query(
          `INSERT INTO public.users (id, email, password_hash)
           VALUES ($1, 'oa@c.test', 'x'), ($2, 'ob@c.test', 'x'), ($3, 'aa@c.test', 'x'), ($4, 'ma@c.test', 'x')`,
          [ownerA, ownerB, adminA, memberA]
        );
        await dbPool.query(
          `INSERT INTO public.accounts (id, name, owner_user_id, status, access_type)
           VALUES ($1, 'Closure A', $3, 'active', 'paid'), ($2, 'Closure B', $4, 'active', 'paid')`,
          [compA, compB, ownerA, ownerB]
        );
        await dbPool.query(
          `INSERT INTO public.profiles (id, user_id, account_id, email, full_name, account_role)
           VALUES (gen_random_uuid(), $1, $5, 'oa@c.test', 'Owner A', 'owner'),
                  (gen_random_uuid(), $2, $6, 'ob@c.test', 'Owner B', 'owner'),
                  (gen_random_uuid(), $3, $5, 'aa@c.test', 'Admin A', 'admin'),
                  (gen_random_uuid(), $4, $5, 'ma@c.test', 'Member A', 'agent')`,
          [ownerA, ownerB, adminA, memberA, compA, compB]
        );
        await dbPool.query(
          `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
           VALUES ($1, $3, 'owner', true),
                  ($2, $4, 'owner', true),
                  ($1, $5, 'admin', true),
                  ($1, $6, 'agent', true)`,
          [compA, compB, ownerA, ownerB, adminA, memberA]
        );
        await dbPool.query(
          `INSERT INTO public.workspace_employees (account_id, user_id, full_name, email, role, access_mode, is_active)
           VALUES ($1, $3, 'Owner A', 'oa@c.test', 'owner', 'full_access', true),
                  ($2, $4, 'Owner B', 'ob@c.test', 'owner', 'full_access', true),
                  ($1, $5, 'Admin A', 'aa@c.test', 'admin', 'full_access', true),
                  ($1, $6, 'Member A', 'ma@c.test', 'employee', 'limited_access', true)`,
          [compA, compB, ownerA, ownerB, adminA, memberA]
        );
        await dbPool.query(
          `INSERT INTO public.ai_agents (id, account_id, created_by, name, provider, model, api_key, is_active)
           VALUES (gen_random_uuid(), $1, $3, 'AI Agent A', 'openai', 'gpt-4o-mini', 'enc-a', true),
                  (gen_random_uuid(), $2, $4, 'AI Agent B', 'openai', 'gpt-4o-mini', 'enc-b', true)`,
          [compA, compB, ownerA, ownerB]
        );
        await dbPool.query(
          `INSERT INTO public.quick_replies (id, account_id, user_id, title, kind, content_text)
           VALUES (gen_random_uuid(), $1, $3, 'Hi A', 'text', 'Hello from A'),
                  (gen_random_uuid(), $2, $4, 'Hi B', 'text', 'Hello from B')`,
          [compA, compB, ownerA, ownerB]
        );
      } finally {
        await dbPool.end();
      }
    }, 60_000);

    afterAll(async () => {
      await closePool().catch(() => {});
      await superPool?.end().catch(() => {});
      for (const [k, v] of Object.entries(origEnv)) {
        if (v !== undefined) process.env[k] = v;
        else delete process.env[k];
      }
      if (pgDir && fs.existsSync(pgDir)) {
        try {
          execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
        } catch {
          // ignore
        }
        fs.rmSync(pgDir, { recursive: true, force: true });
      }
    });

    it('Priority 1: durable ai_accounting_outbox enforces least privilege and recovers all fault states safely', async () => {
      // Non-worker roles denied on ai_accounting_outbox
      for (const [role, url] of [
        ['app', process.env.DATABASE_URL!],
        ['admin', process.env.ADMIN_DATABASE_URL!],
        ['auth', process.env.AUTH_DATABASE_URL!],
        ['webhook', process.env.WEBHOOK_DATABASE_URL!],
      ]) {
        const p = new Pool({ connectionString: url });
        try {
          await expect(p.query(`SELECT id FROM public.ai_accounting_outbox`)).rejects.toThrow(/permission denied/i);
        } finally {
          await p.end();
        }
        expect(role).toBeTruthy();
      }

      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        const baseMs = Math.floor(Date.now() / 60_000) * 60_000 + 10_000;

        // 1. Happy path writes full durable lifecycle: succeeded -> reconciled
        const okOrg = `m923c:ok:${crypto.randomUUID()}`;
        const okKey = `m923c:ok-key:${crypto.randomUUID()}`;
        await executeManagedAiRequest({
          accountId: compA,
          provider: 'mock',
          orgQuotaKey: okOrg,
          idempotencyKey: okKey,
          estimatedTokens: 200,
          enforceQuota: true,
          waitOnQuota: false,
          now: () => baseMs,
          fn: async () => ({ ok: true, usage: { promptTokens: 50, completionTokens: 70, totalTokens: 120 } }),
        });
        const okRow = await dbPool.query<{
          provider_outcome: string;
          accounting_status: string;
          actual_tokens: number;
          usage_source: string;
        }>(`SELECT provider_outcome, accounting_status, actual_tokens, usage_source FROM public.ai_accounting_outbox WHERE idempotency_key = $1`, [okKey]);
        expect(okRow.rows[0]).toEqual({
          provider_outcome: 'succeeded',
          accounting_status: 'reconciled',
          actual_tokens: 120,
          usage_source: 'actual',
        });

        // 2. Concurrent recovery workers on accounting_pending (provider succeeded, DB reconcile interrupted)
        const pendOrg = `m923c:pend:${crypto.randomUUID()}`;
        const pendKey = `m923c:pend-key:${crypto.randomUUID()}`;
        await tryReservePersistentQuota({
          accountId: compA,
          orgQuotaKey: pendOrg,
          estimatedTokens: 300,
          maxOrgRpm: 10,
          maxOrgTpm: 10_000,
          maxWorkspaceRpm: 10,
          idempotencyKey: pendKey,
          now: () => baseMs,
        });
        await dbPool.query(
          `UPDATE public.ai_accounting_outbox
           SET provider_outcome = 'succeeded', accounting_status = 'accounting_pending',
               actual_tokens = 185, usage_source = 'actual', next_retry_at = now() - interval '1 second'
           WHERE idempotency_key = $1`,
          [pendKey]
        );
        const [w1, w2] = await Promise.all([
          processAiAccountingOutboxBatch('worker-1', { limit: 5 }),
          processAiAccountingOutboxBatch('worker-2', { limit: 5 }),
        ]);
        expect(w1.claimed + w2.claimed).toBe(1);
        expect(w1.reconciled + w2.reconciled).toBe(1);
        // Repeat run -> 0 claimed (idempotent)
        const w3 = await processAiAccountingOutboxBatch('worker-3', { limit: 5 });
        expect(w3.claimed).toBe(0);

        // 3. Process crash mid-provider (stale in_progress) -> uncertain + estimated reconciliation (never released)
        const crashOrg = `m923c:crash:${crypto.randomUUID()}`;
        const crashKey = `m923c:crash-key:${crypto.randomUUID()}`;
        await tryReservePersistentQuota({
          accountId: compA,
          orgQuotaKey: crashOrg,
          estimatedTokens: 260,
          maxOrgRpm: 10,
          maxOrgTpm: 10_000,
          maxWorkspaceRpm: 10,
          idempotencyKey: crashKey,
          now: () => baseMs,
        });
        await dbPool.query(
          `UPDATE public.ai_accounting_outbox
           SET provider_outcome = 'in_progress', accounting_status = 'accounting_pending',
               next_retry_at = now() - interval '1 second'
           WHERE idempotency_key = $1`,
          [crashKey]
        );
        const wCrash = await processAiAccountingOutboxBatch('worker-crash', { limit: 5 });
        expect(wCrash.uncertainReconciled).toBe(1);
        const crashRow = await dbPool.query<{
          provider_outcome: string;
          accounting_status: string;
          usage_source: string;
          actual_tokens: number;
        }>(`SELECT provider_outcome, accounting_status, usage_source, actual_tokens FROM public.ai_accounting_outbox WHERE idempotency_key = $1`, [crashKey]);
        expect(crashRow.rows[0]).toEqual({
          provider_outcome: 'uncertain',
          accounting_status: 'reconciled',
          usage_source: 'estimated_uncertain',
          actual_tokens: 260,
        });

        // 4. Failed release recovery -> released
        const relOrg = `m923c:rel:${crypto.randomUUID()}`;
        const relKey = `m923c:rel-key:${crypto.randomUUID()}`;
        await tryReservePersistentQuota({
          accountId: compA,
          orgQuotaKey: relOrg,
          estimatedTokens: 150,
          maxOrgRpm: 10,
          maxOrgTpm: 10_000,
          maxWorkspaceRpm: 10,
          idempotencyKey: relKey,
          now: () => baseMs,
        });
        await dbPool.query(
          `UPDATE public.ai_accounting_outbox
           SET provider_outcome = 'failed_before_charge', accounting_status = 'accounting_pending',
               next_retry_at = now() - interval '1 second'
           WHERE idempotency_key = $1`,
          [relKey]
        );
        const wRel = await processAiAccountingOutboxBatch('worker-rel', { limit: 5 });
        expect(wRel.released).toBe(1);

        // 5. Stale unstarted reservation ('reserved') -> safely released
        const staleOrg = `m923c:stale:${crypto.randomUUID()}`;
        const staleKey = `m923c:stale-key:${crypto.randomUUID()}`;
        await tryReservePersistentQuota({
          accountId: compA,
          orgQuotaKey: staleOrg,
          estimatedTokens: 110,
          maxOrgRpm: 10,
          maxOrgTpm: 10_000,
          maxWorkspaceRpm: 10,
          idempotencyKey: staleKey,
          now: () => baseMs,
        });
        await dbPool.query(
          `UPDATE public.ai_accounting_outbox SET updated_at = now() - interval '10 minutes' WHERE idempotency_key = $1`,
          [staleKey]
        );
        const wStale = await processAiAccountingOutboxBatch('worker-stale', { limit: 5, staleMs: 60_000 });
        expect(wStale.released).toBe(1);
      } finally {
        await dbPool.end();
      }
    });

    it('Priority 2: isolates populated accounts, ai_agents, quick_replies & permits active-admin membership mgmt', async () => {
      for (const tbl of ['ai_agents', 'quick_replies']) {
        const aRows = await withTenantTransaction({ accountId: compA, userId: ownerA }, async (c) =>
          c.query<{ account_id: string }>(`SELECT account_id FROM public.${tbl}`)
        );
        expect(aRows.rows.length).toBe(1);
        expect(aRows.rows[0]?.account_id).toBe(compA);
        const bRows = await withTenantTransaction({ accountId: compB, userId: ownerB }, async (c) =>
          c.query<{ account_id: string }>(`SELECT account_id FROM public.${tbl}`)
        );
        expect(bRows.rows.length).toBe(1);
        expect(bRows.rows[0]?.account_id).toBe(compB);
      }

      // Accounts table isolated to own account
      const acctRows = await withTenantTransaction({ accountId: compA, userId: ownerA }, async (c) =>
        c.query<{ id: string }>(`SELECT id FROM public.accounts`)
      );
      expect(acctRows.rows.length).toBe(1);
      expect(acctRows.rows[0]?.id).toBe(compA);

      // Positive active-admin test: active admin A can update an ordinary member inside Company A
      const upd = await withTenantTransaction({ accountId: compA, userId: adminA }, async (c) =>
        c.query(
          `UPDATE public.account_memberships SET role = 'manager' WHERE account_id = $1 AND user_id = $2`,
          [compA, memberA]
        )
      );
      expect(upd.rowCount).toBe(1);
    });

    it('Priority 3: invokes real POST /api/account/transfer-ownership route against SCRAM runtime role', async () => {
      // Non-member rejected (400)
      authMock.ctx = { userId: ownerA, accountId: compA, role: 'owner' };
      const badReq = new Request('http://localhost/api/account/transfer-ownership', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ newOwnerUserId: ownerB }),
      });
      const badRes = await transferOwnershipPOST(badReq);
      expect(badRes.status).toBe(400);

      // Valid transfer from ownerA -> adminA
      const okReq = new Request('http://localhost/api/account/transfer-ownership', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ newOwnerUserId: adminA }),
      });
      const okRes = await transferOwnershipPOST(okReq);
      expect(okRes.status).toBe(200);

      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        const acct = await dbPool.query<{ owner_user_id: string }>(
          `SELECT owner_user_id FROM public.accounts WHERE id = $1`,
          [compA]
        );
        expect(acct.rows[0]?.owner_user_id).toBe(adminA);

        const mems = await dbPool.query<{ user_id: string; role: string }>(
          `SELECT user_id, role FROM public.account_memberships WHERE account_id = $1 AND user_id IN ($2, $3)`,
          [compA, ownerA, adminA]
        );
        const byUser = Object.fromEntries(mems.rows.map((r) => [r.user_id, r.role]));
        expect(byUser[adminA]).toBe('owner');
        expect(byUser[ownerA]).toBe('admin');

        const emps = await dbPool.query<{ user_id: string; role: string }>(
          `SELECT user_id, role FROM public.workspace_employees WHERE account_id = $1 AND user_id IN ($2, $3)`,
          [compA, ownerA, adminA]
        );
        const empByUser = Object.fromEntries(emps.rows.map((r) => [r.user_id, r.role]));
        expect(empByUser[adminA]).toBe('owner');
        expect(empByUser[ownerA]).toBe('admin');
      } finally {
        await dbPool.end();
      }
    });
  }
);
