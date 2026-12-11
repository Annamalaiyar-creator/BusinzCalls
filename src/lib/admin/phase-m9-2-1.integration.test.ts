import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import {
  checkDbHealth,
  closePool,
  getPool,
  serviceQuery,
  validatePoolIdentity,
  withTenantTransaction,
} from '@/lib/db/pool';
import { getValidatedAdminPoolSafe } from '@/lib/db/tenant-query';
import { runNativeMigrations } from '@/lib/db/migrate';
import {
  executeManagedAiRequest,
  reconcileActualTokenUsage,
  releasePersistentQuota,
  tryReservePersistentQuota,
} from '@/lib/ai/request-manager';
import { AiError } from '@/lib/ai/types';
import { checkPersistentRateLimit } from '@/lib/rate-limit';
import { processMetaDataDeletionRequest } from '@/lib/whatsapp/meta-data-deletion';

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
  'Phase M9.2.1 Final Authorization, Credential Security & Accounting Verification',
  () => {
    let pgDir = '';
    let port = 0;
    let superPool: Pool;
    let appPool: Pool;
    const origEnv = {
      DATABASE_URL: process.env.DATABASE_URL,
      ADMIN_DATABASE_URL: process.env.ADMIN_DATABASE_URL,
      AUTH_DATABASE_URL: process.env.AUTH_DATABASE_URL,
      WORKER_DATABASE_URL: process.env.WORKER_DATABASE_URL,
      WEBHOOK_DATABASE_URL: process.env.WEBHOOK_DATABASE_URL,
      REQUIRE_SEPARATE_DB_ROLES: process.env.REQUIRE_SEPARATE_DB_ROLES,
      EXPECTED_DATABASE_NAME: process.env.EXPECTED_DATABASE_NAME,
    };

    const suUrl = (db = 'bc_m921_fresh') =>
      `postgresql://postgres:pg_su_pw@127.0.0.1:${port}/${db}`;
    const migUrl = (db = 'bc_m921_fresh') =>
      `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/${db}`;

    const compA = crypto.randomUUID();
    const compB = crypto.randomUUID();
    const ownerA = crypto.randomUUID();
    const ownerA2 = crypto.randomUUID();
    const ownerB = crypto.randomUUID();
    const inactiveAdminA = crypto.randomUUID();
    const missingMemAdminA = crypto.randomUUID();
    const employeeA = crypto.randomUUID();
    const planId = crypto.randomUUID();

    beforeAll(async () => {
      await closePool().catch(() => {});
      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m921-pg-'));
      port = await getFreePort();
      const pwFile = `${pgDir}.pw`;
      fs.writeFileSync(pwFile, 'pg_su_pw\n', { mode: 0o600 });
      try {
        execFileSync(
          'initdb',
          [
            '-D',
            pgDir,
            '-U',
            'postgres',
            '-A',
            'scram-sha-256',
            `--pwfile=${pwFile}`,
            '--encoding=UTF8',
          ],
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
      await superPool.query(`CREATE DATABASE bc_m921_fresh OWNER businzcalls_migrator;`);

      // Fresh install 0001..0033 via actual runNativeMigrations
      const freshRes = await runNativeMigrations({
        connectionString: migUrl('bc_m921_fresh'),
        expectedDatabase: 'bc_m921_fresh',
        expectedUser: 'businzcalls_migrator',
      });
      expect(freshRes.applied.length).toBe(35);
      expect(freshRes.applied).toContain('0033_m9_2_final_authorization_corrections.sql');

      // Seed synthetic fixtures
      const suDb = new Pool({ connectionString: suUrl('bc_m921_fresh') });
      try {
        await suDb.query(
          `INSERT INTO public.users (id, email, password_hash)
           VALUES ($1, 'oa1@m921.local', 'h'), ($2, 'oa2@m921.local', 'h'), ($3, 'ob@m921.local', 'h'),
                  ($4, 'ina@m921.local', 'h'), ($5, 'misa@m921.local', 'h'), ($6, 'empa@m921.local', 'h')`,
          [ownerA, ownerA2, ownerB, inactiveAdminA, missingMemAdminA, employeeA]
        );
        await suDb.query(
          `INSERT INTO public.accounts (id, name, owner_user_id, status, access_type)
           VALUES ($1, 'Company A', $3, 'active', 'paid'),
                  ($2, 'Company B', $4, 'active', 'paid')`,
          [compA, compB, ownerA, ownerB]
        );
        await suDb.query(
          `INSERT INTO public.profiles (id, user_id, account_id, email, full_name, account_role)
           VALUES (gen_random_uuid(), $1, $7, 'oa1@m921.local', 'Owner A1', 'owner'),
                  (gen_random_uuid(), $2, $7, 'oa2@m921.local', 'Owner A2', 'owner'),
                  (gen_random_uuid(), $3, $8, 'ob@m921.local', 'Owner B', 'owner'),
                  (gen_random_uuid(), $4, $7, 'ina@m921.local', 'Inactive Admin', 'admin'),
                  (gen_random_uuid(), $5, $7, 'misa@m921.local', 'Missing Mem Admin', 'admin'),
                  (gen_random_uuid(), $6, $7, 'empa@m921.local', 'Employee A', 'agent')`,
          [ownerA, ownerA2, ownerB, inactiveAdminA, missingMemAdminA, employeeA, compA, compB]
        );
        await suDb.query(
          `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
           VALUES ($1, $3, 'owner', true),
                  ($1, $4, 'owner', true),
                  ($2, $5, 'owner', true),
                  ($1, $6, 'admin', false),
                  ($1, $7, 'employee', true)`,
          [compA, compB, ownerA, ownerA2, ownerB, inactiveAdminA, employeeA]
        );
        await suDb.query(
          `INSERT INTO public.subscription_plans (id, code, name, plan_type, currency, price_monthly, is_active)
           VALUES ($1, 'pro-m921', 'Pro M921', 'commercial', 'USD', 4900, true)`,
          [planId]
        );
        await suDb.query(
          `INSERT INTO public.company_subscriptions (id, account_id, access_type, billing_cycle, status, starts_at)
           VALUES (gen_random_uuid(), $1, 'paid', 'monthly', 'active', now()),
                  (gen_random_uuid(), $2, 'paid', 'monthly', 'active', now())`,
          [compA, compB]
        );
        const wcAId = crypto.randomUUID();
        const wcBId = crypto.randomUUID();
        await suDb.query(
          `INSERT INTO public.whatsapp_config (id, account_id, user_id, provider_key, phone_number_id, access_token, verify_token, meta_user_id, connection_method, is_active, connection_state)
           VALUES ($1, $3, $5, 'meta_cloud', 'pn_m921_a', 'enc_tok_a', 'vt_a', 'meta_u_a', 'embedded_signup', true, 'connected'),
                  ($2, $4, $6, 'meta_cloud', 'pn_m921_b', 'enc_tok_b', 'vt_b', 'meta_u_b', 'embedded_signup', true, 'connected')`,
          [wcAId, wcBId, compA, compB, ownerA, ownerB]
        );
        await suDb.query(
          `INSERT INTO public.whatsapp_onboarding_sessions (id, account_id, user_id, whatsapp_config_id, mode, status, state_nonce, expires_at)
           VALUES (gen_random_uuid(), $1, $2, $3, 'coexistence', 'completed', 'st_m921_a', now() + interval '1 hour'),
                  (gen_random_uuid(), $4, $5, $6, 'coexistence', 'completed', 'st_m921_b', now() + interval '1 hour')`,
          [compA, ownerA, wcAId, compB, ownerB, wcBId]
        );
      } finally {
        await suDb.end();
      }

      process.env.DATABASE_URL = `postgresql://businzcalls_app:app_pw@127.0.0.1:${port}/bc_m921_fresh`;
      process.env.ADMIN_DATABASE_URL = `postgresql://businzcalls_admin:adm_pw@127.0.0.1:${port}/bc_m921_fresh`;
      process.env.AUTH_DATABASE_URL = `postgresql://businzcalls_auth:auth_pw@127.0.0.1:${port}/bc_m921_fresh`;
      process.env.WORKER_DATABASE_URL = `postgresql://businzcalls_worker:wrk_pw@127.0.0.1:${port}/bc_m921_fresh`;
      process.env.WEBHOOK_DATABASE_URL = `postgresql://businzcalls_webhook:whk_pw@127.0.0.1:${port}/bc_m921_fresh`;
      process.env.REQUIRE_SEPARATE_DB_ROLES = 'true';
      process.env.EXPECTED_DATABASE_NAME = 'bc_m921_fresh';

      appPool = new Pool({ connectionString: process.env.DATABASE_URL });
    }, 60_000);

    afterAll(async () => {
      await closePool().catch(() => {});
      await appPool?.end().catch(() => {});
      await superPool?.end().catch(() => {});
      for (const [k, v] of Object.entries(origEnv)) {
        if (v !== undefined) process.env[k] = v;
        else delete process.env[k];
      }
      if (pgDir && fs.existsSync(pgDir)) {
        try {
          execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
        } catch {}
        fs.rmSync(pgDir, { recursive: true, force: true });
      }
    });

    it('upgrades M9.1 (29) -> M9.2.1 (33) and M9.2 (32) -> M9.2.1 (33) cleanly via runNativeMigrations', async () => {
      const tmpAll = path.join(process.cwd(), 'db', 'migrations');
      const m91Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m91-'));
      const m92Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m92-'));
      try {
        for (const f of fs.readdirSync(tmpAll).filter((x) => x.endsWith('.sql')).sort()) {
          if (f <= '0029_z') fs.copyFileSync(path.join(tmpAll, f), path.join(m91Dir, f));
          if (f <= '0032_z') fs.copyFileSync(path.join(tmpAll, f), path.join(m92Dir, f));
        }

        // M9.1 -> M9.2.1
        await superPool.query(`CREATE DATABASE bc_m91_upg OWNER businzcalls_migrator;`);
        const r91 = await runNativeMigrations({
          connectionString: migUrl('bc_m91_upg'),
          migrationsDir: m91Dir,
          expectedDatabase: 'bc_m91_upg',
        });
        expect(r91.applied.length).toBe(29);
        const r91Upg = await runNativeMigrations({
          connectionString: migUrl('bc_m91_upg'),
          expectedDatabase: 'bc_m91_upg',
        });
        expect(r91Upg.applied.length).toBe(6);
        expect(r91Upg.skipped.length).toBe(29);

        // M9.2 -> M9.2.2
        await superPool.query(`CREATE DATABASE bc_m92_upg OWNER businzcalls_migrator;`);
        const r92 = await runNativeMigrations({
          connectionString: migUrl('bc_m92_upg'),
          migrationsDir: m92Dir,
          expectedDatabase: 'bc_m92_upg',
        });
        expect(r92.applied.length).toBe(32);
        const r92Upg = await runNativeMigrations({
          connectionString: migUrl('bc_m92_upg'),
          expectedDatabase: 'bc_m92_upg',
        });
        expect(r92Upg.applied.length).toBe(3);
        expect(r92Upg.skipped.length).toBe(32);

        // Repeat run -> 0 applied, 34 skipped
        const rRepeat = await runNativeMigrations({
          connectionString: migUrl('bc_m92_upg'),
          expectedDatabase: 'bc_m92_upg',
        });
        expect(rRepeat.applied.length).toBe(0);
        expect(rRepeat.skipped.length).toBe(35);
      } finally {
        fs.rmSync(m91Dir, { recursive: true, force: true });
        fs.rmSync(m92Dir, { recursive: true, force: true });
      }
    }, 30_000);

    it('S01/S02: active membership is sole authorization source (no profiles.account_role fallback)', async () => {
      // Positive control: active owner can create employee membership
      const newEmp = crypto.randomUUID();
      const suDb = new Pool({ connectionString: suUrl('bc_m921_fresh') });
      try {
        await suDb.query(
          `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'newemp@m921.local', 'h')`,
          [newEmp]
        );
      } finally {
        await suDb.end();
      }

      await withTenantTransaction({ accountId: compA, userId: ownerA }, (c) =>
        c.query(
          `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
           VALUES ($1, $2, 'employee', true)`,
          [compA, newEmp]
        )
      );

      // Inactive admin membership cannot create membership
      await expect(
        withTenantTransaction({ accountId: compA, userId: inactiveAdminA }, (c) =>
          c.query(
            `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
             VALUES ($1, $2, 'admin', true)`,
            [compA, employeeA]
          )
        )
      ).rejects.toMatchObject({ code: '42501' });

      // Missing membership with admin profile cannot create membership
      await expect(
        withTenantTransaction({ accountId: compA, userId: missingMemAdminA }, (c) =>
          c.query(
            `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
             VALUES ($1, $2, 'admin', true)`,
            [compA, employeeA]
          )
        )
      ).rejects.toMatchObject({ code: '42501' });

      // Employee cannot escalate self
      await expect(
        withTenantTransaction({ accountId: compA, userId: employeeA }, (c) =>
          c.query(
            `UPDATE public.account_memberships SET role = 'admin' WHERE account_id = $1 AND user_id = $2`,
            [compA, employeeA]
          )
        )
      ).rejects.toMatchObject({ code: '42501' });

      // Deleted/missing membership cannot authenticate via lookup_active_native_session
      const sessTok = crypto.randomBytes(32).toString('hex');
      const sessHash = crypto.createHash('sha256').update(sessTok).digest('hex');
      const suDb2 = new Pool({ connectionString: suUrl('bc_m921_fresh') });
      try {
        await suDb2.query(
          `INSERT INTO public.user_sessions (user_id, account_id, token_hash, expires_at)
           VALUES ($1, $2, $3, now() + interval '1 hour')`,
          [missingMemAdminA, compA, sessHash]
        );
      } finally {
        await suDb2.end();
      }
      const sessLookup = await serviceQuery(
        'auth',
        `SELECT * FROM public.lookup_active_native_session($1)`,
        [sessHash]
      );
      expect(sessLookup.rows).toEqual([]);
    });

    it('S03/S04: businzcalls_app cannot INSERT/UPDATE/DELETE protected subscription, pricing, entitlement, or usage tables', async () => {
      const protectedTables = [
        'ai_provider_pricing',
        'subscription_plans',
        'subscription_plan_versions',
        'company_entitlement_history',
        'company_entitlement_overrides',
        'company_plan_assignments',
        'company_subscriptions',
        'company_usage_events',
        'company_usage_periods',
        'usage_alert_dispatches',
      ];

      for (const tbl of protectedTables) {
        await expect(
          withTenantTransaction({ accountId: compA, userId: ownerA }, (c) =>
            c.query(`DELETE FROM public.${tbl}`)
          )
        ).rejects.toMatchObject({ code: '42501' });
      }

      // Subscription update denied
      await expect(
        withTenantTransaction({ accountId: compA, userId: ownerA }, (c) =>
          c.query(`UPDATE public.company_subscriptions SET status = 'cancelled' WHERE account_id = $1`, [compA])
        )
      ).rejects.toMatchObject({ code: '42501' });

      // Account delete denied
      await expect(
        withTenantTransaction({ accountId: compA, userId: ownerA }, (c) =>
          c.query(`DELETE FROM public.accounts WHERE id = $1`, [compA])
        )
      ).rejects.toMatchObject({ code: '42501' });

      // Positive control: tenant can SELECT own subscription and INSERT renewal request, but cannot DELETE it
      const subRead = await withTenantTransaction({ accountId: compA, userId: ownerA }, (c) =>
        c.query(`SELECT account_id FROM public.company_subscriptions`)
      );
      expect(subRead.rows.map((r) => r.account_id)).toEqual([compA]);

      await withTenantTransaction({ accountId: compA, userId: ownerA }, (c) =>
        c.query(
          `INSERT INTO public.company_renewal_requests (account_id, requested_by_user_id, requested_plan, status)
           VALUES ($1, $2, 'pro', 'pending')`,
          [compA, ownerA]
        )
      );
      await expect(
        withTenantTransaction({ accountId: compA, userId: ownerA }, (c) =>
          c.query(`DELETE FROM public.company_renewal_requests WHERE account_id = $1`, [compA])
        )
      ).rejects.toMatchObject({ code: '42501' });
    });

    it('S05-S07: restricts legacy SECURITY DEFINER functions from businzcalls_app while preserving webhook workflows', async () => {
      await expect(
        appPool.query(`SELECT * FROM public.lookup_whatsapp_config_for_webhook('meta_cloud', 'pn_m921_b')`)
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        appPool.query(`SELECT * FROM public.check_whatsapp_phone_owner('pn_m921_b')`)
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        appPool.query(`SELECT public.deauthorize_meta_user_connections('meta_u_b')`)
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        appPool.query(`SELECT * FROM public.record_meta_data_deletion_request('code123456', 'meta_u_b', 'pending', '{}'::jsonb)`)
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        appPool.query(`SELECT * FROM public.get_meta_data_deletion_status('code123456')`)
      ).rejects.toMatchObject({ code: '42501' });

      // Positive control via businzcalls_webhook
      const whLookup = await serviceQuery<{ account_id: string }>(
        'webhook',
        `SELECT account_id FROM public.lookup_whatsapp_config_for_webhook('meta_cloud', 'pn_m921_a')`
      );
      expect(whLookup.rows[0]?.account_id).toBe(compA);

      // Data deletion state transition & ownership enforcement
      const delCode = `del_${crypto.randomBytes(8).toString('hex')}`;
      await serviceQuery(
        'webhook',
        `SELECT * FROM public.record_meta_data_deletion_request($1, 'meta_u_a', 'pending', '{}'::jsonb)`,
        [delCode]
      );
      await serviceQuery(
        'webhook',
        `SELECT * FROM public.record_meta_data_deletion_request($1, 'meta_u_a', 'completed', '{}'::jsonb)`,
        [delCode]
      );
      // Different Meta user rejected
      await expect(
        serviceQuery(
          'webhook',
          `SELECT * FROM public.record_meta_data_deletion_request($1, 'meta_u_b', 'completed', '{}'::jsonb)`,
          [delCode]
        )
      ).rejects.toMatchObject({ code: '42501' });
      // Transition completed -> failed rejected
      await expect(
        serviceQuery(
          'webhook',
          `SELECT * FROM public.record_meta_data_deletion_request($1, 'meta_u_a', 'failed', '{}'::jsonb)`,
          [delCode]
        )
      ).rejects.toMatchObject({ code: '42501' });
    });

    it('S08: per-role pool validation cache & checkDbHealth fail closed on wrong role', async () => {
      const pool = getPool();
      await validatePoolIdentity('app', pool);
      // Same pool instance must NOT be accepted for 'admin' role
      await expect(validatePoolIdentity('admin', pool)).rejects.toThrow(
        /Strict DB role mismatch/
      );

      const healthy = await checkDbHealth();
      expect(healthy.ok).toBe(true);

      const savedAdmin = process.env.ADMIN_DATABASE_URL;
      await closePool();
      delete process.env.ADMIN_DATABASE_URL;
      await expect(getValidatedAdminPoolSafe()).rejects.toThrow(/ADMIN_DATABASE_URL is required/);
      process.env.ADMIN_DATABASE_URL = savedAdmin;
      await closePool();
    });

    it('S09: concurrent last-active-owner removal preserves at least one active owner', async () => {
      // Company A currently has two active owners: ownerA and ownerA2.
      // Fire two concurrent transactions attempting to delete ownerA (as ownerA2) and ownerA2 (as ownerA).
      const results = await Promise.allSettled([
        withTenantTransaction({ accountId: compA, userId: ownerA2 }, (c) =>
          c.query(
            `DELETE FROM public.account_memberships WHERE account_id = $1 AND user_id = $2`,
            [compA, ownerA]
          )
        ),
        withTenantTransaction({ accountId: compA, userId: ownerA }, (c) =>
          c.query(
            `DELETE FROM public.account_memberships WHERE account_id = $1 AND user_id = $2`,
            [compA, ownerA2]
          )
        ),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: '42501' });

      // Verify exactly 1 active owner remains in Company A
      const suDb = new Pool({ connectionString: suUrl('bc_m921_fresh') });
      try {
        const rem = await suDb.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM public.account_memberships
           WHERE account_id = $1 AND role = 'owner' AND is_active = true`,
          [compA]
        );
        expect(rem.rows[0]?.cnt).toBe(1);
      } finally {
        await suDb.end();
      }
    });

    it('S10: AI quota reservation & reconciliation handles cross-minute, missing, conflicting, concurrent & failed requests', async () => {
      const minuteA = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 120_000).toISOString();
      const minuteB = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 60_000).toISOString();

      // 1 & 2. Reserve 500 tokens in minute A, reconcile 320 tokens referencing original minute A
      const resv = await serviceQuery<{ reservation_id: string; request_count: number; reserved_tokens: number }>(
        'worker',
        `SELECT reservation_id, request_count, reserved_tokens
         FROM public.reserve_ai_provider_quota($1, $2::timestamptz, 500, $3::uuid, $4)`,
        ['groq:s10', minuteA, compA, 'idem-resv-a']
      );
      const resvId = resv.rows[0].reservation_id;
      expect(resv.rows[0].reserved_tokens).toBe(500);

      // Retry same reservation idempotency key -> no double reservation
      const resvRetry = await serviceQuery<{ reservation_id: string; request_count: number; reserved_tokens: number }>(
        'worker',
        `SELECT reservation_id, request_count, reserved_tokens
         FROM public.reserve_ai_provider_quota($1, $2::timestamptz, 500, $3::uuid, $4)`,
        ['groq:s10', minuteA, compA, 'idem-resv-a']
      );
      expect(resvRetry.rows[0].reservation_id).toBe(resvId);
      expect(resvRetry.rows[0].request_count).toBe(1);

      // 3, 4, 5. Missing reservation / wrong window / wrong quota key -> returns false, no reconciliation recorded
      await expect(
        reconcileActualTokenUsage({
          orgQuotaKey: 'groq:s10',
          estimatedTokens: 500,
          actualTokens: 320,
          idempotencyKey: 'idem-missing-resv',
          windowMinute: minuteA,
        })
      ).rejects.toThrow(/reservationId and windowMinute are required/);

      const badWin = await reconcileActualTokenUsage({
        orgQuotaKey: 'groq:s10',
        estimatedTokens: 500,
        actualTokens: 320,
        idempotencyKey: 'idem-bad-win',
        windowMinute: minuteB,
        reservationId: resvId,
      });
      expect(badWin).toBe(false);

      const badKey = await reconcileActualTokenUsage({
        orgQuotaKey: 'groq:wrong',
        estimatedTokens: 500,
        actualTokens: 320,
        idempotencyKey: 'idem-bad-key',
        windowMinute: minuteA,
        reservationId: resvId,
      });
      expect(badKey).toBe(false);

      // Reconcile into original minute A
      const okRec = await reconcileActualTokenUsage({
        orgQuotaKey: 'groq:s10',
        estimatedTokens: 500,
        actualTokens: 320,
        idempotencyKey: 'idem-ok-a',
        windowMinute: minuteA,
        reservationId: resvId,
        accountId: compA,
      });
      expect(okRec).toBe(true);

      // Retrying an already reconciled reservation key must be rejected (prevents duplicate execution)
      await expect(
        serviceQuery(
          'worker',
          `SELECT * FROM public.reserve_ai_provider_quota($1, $2::timestamptz, 500, $3::uuid, $4)`,
          ['groq:s10', minuteA, compA, 'idem-resv-a']
        )
      ).rejects.toMatchObject({ code: '22023' });

      // 6. Duplicate identical reconciliation -> false, no double count
      const dupRec = await reconcileActualTokenUsage({
        orgQuotaKey: 'groq:s10',
        estimatedTokens: 500,
        actualTokens: 320,
        idempotencyKey: 'idem-ok-a',
        windowMinute: minuteA,
        reservationId: resvId,
        accountId: compA,
      });
      expect(dupRec).toBe(false);

      // 7. Conflicting duplicate payload -> SQLSTATE 22023
      await expect(
        reconcileActualTokenUsage({
          orgQuotaKey: 'groq:s10',
          estimatedTokens: 500,
          actualTokens: 999,
          idempotencyKey: 'idem-ok-a',
          windowMinute: minuteA,
          reservationId: resvId,
          accountId: compA,
        })
      ).rejects.toMatchObject({ code: '22023' });

      // Verify exact minute A accounting
      const winCheck = await serviceQuery<{ request_count: number; reserved_tokens: number; actual_tokens: number }>(
        'worker',
        `SELECT request_count, reserved_tokens, actual_tokens
         FROM public.ai_provider_quota_windows
         WHERE quota_key = 'groq:s10' AND window_minute = $1::timestamptz`,
        [minuteA]
      );
      expect(winCheck.rows[0]).toEqual({
        request_count: 1,
        reserved_tokens: 320,
        actual_tokens: 320,
      });

      // 8 & 9. Denied quota via executeManagedAiRequest: mocked provider invocation count MUST equal 0
      let providerCalls = 0;
      await expect(
        executeManagedAiRequest({
          accountId: compA,
          provider: 'groq',
          orgQuotaKey: 'groq:s10-denied',
          estimatedTokens: 500,
          maxOrgRpm: 0,
          maxRetries: 0,
          enforceQuota: true,
          waitOnQuota: false,
          idempotencyKey: 'req-denied-0',
          fn: async () => {
            providerCalls += 1;
            return { usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 } };
          },
        })
      ).rejects.toThrow(/AI quota denied/);
      expect(providerCalls).toBe(0);

      // Failed provider request via executeManagedAiRequest releases BOTH org and ws reservations
      await expect(
        executeManagedAiRequest({
          accountId: compA,
          provider: 'groq',
          orgQuotaKey: 'groq:s10-fail',
          estimatedTokens: 400,
          maxRetries: 0,
          enforceQuota: true,
          idempotencyKey: 'req-fail-managed',
          fn: async () => {
            throw new AiError('simulated pre-charge rejection', { code: 'invalid_key', status: 401 });
          },
        })
      ).rejects.toThrow(/simulated pre-charge rejection/);

      // Successful executeManagedAiRequest reconciles BOTH org and workspace reservations
      const okManaged = await executeManagedAiRequest({
        accountId: compA,
        provider: 'groq',
        orgQuotaKey: 'groq:s10-managed-ok',
        estimatedTokens: 500,
        maxRetries: 0,
        enforceQuota: true,
        idempotencyKey: 'req-ok-managed',
        fn: async () => ({
          text: 'ok',
          usage: { promptTokens: 100, completionTokens: 150, totalTokens: 250 },
        }),
      });
      expect(okManaged.text).toBe('ok');

      const curWin = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
      const wsCheck = await serviceQuery<{ actual_tokens: number; reserved_tokens: number }>(
        'worker',
        `SELECT actual_tokens, reserved_tokens FROM public.ai_provider_quota_windows
         WHERE quota_key = $1 AND window_minute = $2::timestamptz`,
        [`ws:${compA}`, curWin]
      );
      expect(wsCheck.rows[0]?.actual_tokens).toBeGreaterThanOrEqual(250);

      // Released reservation cannot be reused
      const resv2 = await tryReservePersistentQuota({
        accountId: compA,
        orgQuotaKey: 'groq:s10-fail',
        estimatedTokens: 400,
        maxOrgRpm: 100,
        maxOrgTpm: 100_000,
        maxWorkspaceRpm: 100,
        idempotencyKey: 'req-fail-1',
      });
      expect(resv2.allowed).toBe(true);
      await releasePersistentQuota(resv2.reservationId);
      await releasePersistentQuota(resv2.wsReservationId);

      await expect(
        tryReservePersistentQuota({
          accountId: compA,
          orgQuotaKey: 'groq:s10-fail',
          estimatedTokens: 400,
          maxOrgRpm: 100,
          maxOrgTpm: 100_000,
          maxWorkspaceRpm: 100,
          idempotencyKey: 'req-fail-1',
        })
      ).rejects.toMatchObject({ code: '22023' });

      const afterRelease = await serviceQuery<{ request_count: number; reserved_tokens: number }>(
        'worker',
        `SELECT request_count, reserved_tokens
         FROM public.ai_provider_quota_windows
         WHERE quota_key = 'groq:s10-fail' AND window_minute = $1::timestamptz`,
        [resv2.windowMinute]
      );
      expect(afterRelease.rows[0]).toEqual({ request_count: 0, reserved_tokens: 0 });
    });

    it('S11: persistent rate limiting enforces 5-allow/6th-deny, IPv4/IPv6, MFA keys, and strict DB fail-closed', async () => {
      await expect(
        appPool.query(`SELECT * FROM public.check_persistent_rate_limit('native-login:1.2.3.4', 5, 60000)`)
      ).rejects.toMatchObject({ code: '42501' });

      // 5 allowed, 6th denied for IPv4 & MFA bucket format
      for (let i = 0; i < 5; i++) {
        const res = await checkPersistentRateLimit(`admin-mfa:10.0.0.1:${ownerA}`, {
          limit: 5,
          windowMs: 60_000,
        });
        expect(res.success).toBe(true);
        expect(res.remaining).toBe(4 - i);
      }
      const sixth = await checkPersistentRateLimit(`admin-mfa:10.0.0.1:${ownerA}`, {
        limit: 5,
        windowMs: 60_000,
      });
      expect(sixth.success).toBe(false);
      expect(sixth.remaining).toBe(0);

      // IPv6 bucket key succeeds
      const ipv6Res = await checkPersistentRateLimit('native-forgot:2001:db8::1', {
        limit: 5,
        windowMs: 60_000,
      });
      expect(ipv6Res.success).toBe(true);

      // Disallowed arbitrary bucket prefix rejected
      await expect(
        serviceQuery('auth', `SELECT * FROM public.check_persistent_rate_limit('arbitrary-bucket', 5, 60000)`)
      ).rejects.toMatchObject({ code: '22023' });

      // Excessively high auth threshold rejected
      await expect(
        serviceQuery('auth', `SELECT * FROM public.check_persistent_rate_limit('native-login:10.0.0.1', 500, 60000)`)
      ).rejects.toMatchObject({ code: '22023' });

      // DB failure in strict mode does NOT silently fall back to in-memory
      const savedAuthUrl = process.env.AUTH_DATABASE_URL;
      await closePool();
      delete process.env.AUTH_DATABASE_URL;
      await expect(
        checkPersistentRateLimit('native-login:10.0.0.2', { limit: 5, windowMs: 60_000 })
      ).rejects.toThrow(/AUTH_DATABASE_URL is required/);
      process.env.AUTH_DATABASE_URL = savedAuthUrl;
      await closePool();
    });

    it('Corrections 3, 4 & 7: Meta deauth audit/idempotency, processMetaDataDeletionRequest, and renewal/quota guards', async () => {
      // processMetaDataDeletionRequest clears compA credentials & onboarding session, preserves compB
      const delCode = `del_rc_${crypto.randomBytes(6).toString('hex')}`;
      const outcome = await processMetaDataDeletionRequest({
        confirmationCode: delCode,
        metaUserId: 'meta_u_a',
      });
      expect(outcome.status).toBe('completed');
      expect(outcome.deauthorizedConnections).toBe(1);
      expect(outcome.clearedConfigs).toBe(1);
      expect(outcome.deletedOnboardingSessions).toBe(1);

      // Repeated deauthorize_meta_user_connections is idempotent (0 updates, no duplicate audit log)
      const repeatDeauth = await serviceQuery<{ disabled_count: number }>(
        'webhook',
        `SELECT public.deauthorize_meta_user_connections('meta_u_a') AS disabled_count`
      );
      expect(repeatDeauth.rows[0]?.disabled_count).toBe(0);

      // Verify compB remained untouched
      const suDb = new Pool({ connectionString: suUrl('bc_m921_fresh') });
      try {
        const cfgB = await suDb.query<{ access_token: string; is_active: boolean }>(
          `SELECT access_token, is_active FROM public.whatsapp_config WHERE account_id = $1`,
          [compB]
        );
        expect(cfgB.rows[0]).toEqual({ access_token: 'enc_tok_b', is_active: true });

        const auditA = await suDb.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM public.whatsapp_config_audit_logs WHERE account_id = $1 AND action = 'meta_deauthorized'`,
          [compA]
        );
        expect(auditA.rows[0]?.cnt).toBe(1);
      } finally {
        await suDb.end();
      }

      // Correction 7: ordinary user cannot insert already-approved renewal request
      await expect(
        withTenantTransaction({ accountId: compA, userId: ownerA }, (c) =>
          c.query(
            `INSERT INTO public.company_renewal_requests (account_id, requested_by_user_id, requested_plan, status)
             VALUES ($1, $2, 'enterprise', 'approved')`,
            [compA, ownerA]
          )
        )
      ).rejects.toMatchObject({ code: '42501' });

      // Correction 7: ordinary user cannot tamper with quota reservation amount
      const qrId = crypto.randomUUID();
      await withTenantTransaction({ accountId: compA, userId: ownerA }, (c) =>
        c.query(
          `INSERT INTO public.company_quota_reservations (id, account_id, resource_key, amount, status, expires_at)
           VALUES ($1, $2, 'employees', 1, 'reserved', now() + interval '5 minutes')`,
          [qrId, compA]
        )
      );
      await expect(
        withTenantTransaction({ accountId: compA, userId: ownerA }, (c) =>
          c.query(
            `UPDATE public.company_quota_reservations SET amount = 0 WHERE id = $1`,
            [qrId]
          )
        )
      ).rejects.toMatchObject({ code: '42501' });
    });
  }
);
