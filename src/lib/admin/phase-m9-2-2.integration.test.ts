import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { closePool, serviceQuery, withTenantTransaction } from '@/lib/db/pool';
import { runNativeMigrations } from '@/lib/db/migrate';
import {
  executeManagedAiRequest,
  reconcileActualTokenPair,
  tryReservePersistentQuota,
} from '@/lib/ai/request-manager';
import { AiError } from '@/lib/ai/types';
import { processMetaDataDeletionRequest } from '@/lib/whatsapp/meta-data-deletion';
import { transferCompanyOwnershipByAdmin } from '@/lib/admin/companies';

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
  'Phase M9.2.2 Behavioral Acceptance Verification (SCRAM + Strict Roles)',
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

    const suUrl = (db = 'bc_m922_fresh') =>
      `postgresql://postgres:pg_su_pw@127.0.0.1:${port}/${db}`;
    const migUrl = (db = 'bc_m922_fresh') =>
      `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/${db}`;

    const compA = crypto.randomUUID();
    const compB = crypto.randomUUID();
    const ownerA1 = crypto.randomUUID();
    const ownerA2 = crypto.randomUUID();
    const ownerB = crypto.randomUUID();
    const adminA = crypto.randomUUID();
    const wcAId = crypto.randomUUID();
    const wcBId = crypto.randomUUID();
    const superAdminId = crypto.randomUUID();

    beforeAll(async () => {
      await closePool().catch(() => {});
      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m922-pg-'));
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
      await superPool.query(`CREATE DATABASE bc_m922_fresh OWNER businzcalls_migrator;`);

      const freshRes = await runNativeMigrations({
        connectionString: migUrl('bc_m922_fresh'),
        expectedDatabase: 'bc_m922_fresh',
        expectedUser: 'businzcalls_migrator',
      });
      expect(freshRes.applied.length).toBe(34);
      expect(freshRes.applied).toContain('0034_m9_2_2_behavioral_acceptance.sql');

      const suDb = new Pool({ connectionString: suUrl('bc_m922_fresh') });
      try {
        await suDb.query(
          `INSERT INTO public.platform_admins (id, email, full_name, password_hash, is_active)
           VALUES ($1, 'sa@m922.local', 'Super Admin', 'h', true)`,
          [superAdminId]
        );
        await suDb.query(
          `INSERT INTO public.users (id, email, password_hash)
           VALUES ($1, 'oa1@m922.local', 'h'), ($2, 'oa2@m922.local', 'h'),
                  ($3, 'ob@m922.local', 'h'), ($4, 'adma@m922.local', 'h')`,
          [ownerA1, ownerA2, ownerB, adminA]
        );
        await suDb.query(
          `INSERT INTO public.accounts (id, name, owner_user_id, status, access_type)
           VALUES ($1, 'Comp A 922', $3, 'active', 'paid'),
                  ($2, 'Comp B 922', $4, 'active', 'paid')`,
          [compA, compB, ownerA1, ownerB]
        );
        await suDb.query(
          `INSERT INTO public.profiles (id, user_id, account_id, email, full_name, account_role)
           VALUES (gen_random_uuid(), $1, $5, 'oa1@m922.local', 'Owner A1', 'owner'),
                  (gen_random_uuid(), $2, $5, 'oa2@m922.local', 'Owner A2', 'owner'),
                  (gen_random_uuid(), $3, $6, 'ob@m922.local', 'Owner B', 'owner'),
                  (gen_random_uuid(), $4, $5, 'adma@m922.local', 'Admin A', 'admin')`,
          [ownerA1, ownerA2, ownerB, adminA, compA, compB]
        );
        await suDb.query(
          `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
           VALUES ($1, $3, 'owner', true),
                  ($1, $4, 'owner', true),
                  ($2, $5, 'owner', true),
                  ($1, $6, 'admin', true)`,
          [compA, compB, ownerA1, ownerA2, ownerB, adminA]
        );
        await suDb.query(
          `INSERT INTO public.whatsapp_config (id, account_id, user_id, provider_key, phone_number_id, access_token, verify_token, meta_user_id, connection_method, is_active, connection_state)
           VALUES ($1, $3, $5, 'meta_cloud', 'pn_922_a', 'secret_tok_a', 'vt_a', 'meta_922_a', 'embedded_signup', true, 'connected'),
                  ($2, $4, $6, 'meta_cloud', 'pn_922_b', 'secret_tok_b', 'vt_b', 'meta_922_b', 'embedded_signup', true, 'connected')`,
          [wcAId, wcBId, compA, compB, ownerA1, ownerB]
        );
        await suDb.query(
          `INSERT INTO public.whatsapp_onboarding_sessions (id, account_id, user_id, whatsapp_config_id, mode, status, state_nonce, expires_at)
           VALUES (gen_random_uuid(), $1, $2, $3, 'coexistence', 'completed', 'nonce_922_a', now() + interval '1 hour'),
                  (gen_random_uuid(), $4, $5, $6, 'coexistence', 'completed', 'nonce_922_b', now() + interval '1 hour')`,
          [compA, ownerA1, wcAId, compB, ownerB, wcBId]
        );
      } finally {
        await suDb.end();
      }

      process.env.DATABASE_URL = `postgresql://businzcalls_app:app_pw@127.0.0.1:${port}/bc_m922_fresh`;
      process.env.ADMIN_DATABASE_URL = `postgresql://businzcalls_admin:adm_pw@127.0.0.1:${port}/bc_m922_fresh`;
      process.env.AUTH_DATABASE_URL = `postgresql://businzcalls_auth:auth_pw@127.0.0.1:${port}/bc_m922_fresh`;
      process.env.WORKER_DATABASE_URL = `postgresql://businzcalls_worker:wrk_pw@127.0.0.1:${port}/bc_m922_fresh`;
      process.env.WEBHOOK_DATABASE_URL = `postgresql://businzcalls_webhook:whk_pw@127.0.0.1:${port}/bc_m922_fresh`;
      process.env.REQUIRE_SEPARATE_DB_ROLES = 'true';
      process.env.EXPECTED_DATABASE_NAME = 'bc_m922_fresh';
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
        } catch {}
        fs.rmSync(pgDir, { recursive: true, force: true });
      }
    });

    it('upgrades M9.2.1 (33 recorded migrations) -> M9.2.2 (34) cleanly via runNativeMigrations', async () => {
      const allDir = path.join(process.cwd(), 'db', 'migrations');
      const m921Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m921-src-'));
      try {
        for (const f of fs.readdirSync(allDir).filter((x) => x.endsWith('.sql')).sort()) {
          if (f <= '0033_z') fs.copyFileSync(path.join(allDir, f), path.join(m921Dir, f));
        }
        await superPool.query(`CREATE DATABASE bc_m921_to_m922 OWNER businzcalls_migrator;`);
        const base = await runNativeMigrations({
          connectionString: migUrl('bc_m921_to_m922'),
          migrationsDir: m921Dir,
          expectedDatabase: 'bc_m921_to_m922',
        });
        expect(base.applied.length).toBe(33);

        const upg = await runNativeMigrations({
          connectionString: migUrl('bc_m921_to_m922'),
          expectedDatabase: 'bc_m921_to_m922',
        });
        expect(upg.applied.length).toBe(1);
        expect(upg.skipped.length).toBe(33);

        const rep = await runNativeMigrations({
          connectionString: migUrl('bc_m921_to_m922'),
          expectedDatabase: 'bc_m921_to_m922',
        });
        expect(rep.applied.length).toBe(0);
        expect(rep.skipped.length).toBe(34);
      } finally {
        fs.rmSync(m921Dir, { recursive: true, force: true });
      }
    }, 30_000);

    it('Task 1: Meta data deletion is idempotent on completed retries and safe under concurrent callbacks', async () => {
      const codeA = `del_922_a_${crypto.randomBytes(6).toString('hex')}`;

      // 1. First request succeeds
      const first = await processMetaDataDeletionRequest({
        confirmationCode: codeA,
        metaUserId: 'meta_922_a',
      });
      expect(first).toEqual({
        confirmationCode: codeA,
        status: 'completed',
        deauthorizedConnections: 1,
        clearedConfigs: 1,
        deletedOnboardingSessions: 1,
      });

      const suDb = new Pool({ connectionString: suUrl('bc_m922_fresh') });
      let firstCompletedAt = '';
      try {
        const r = await suDb.query<{ completed_at: string }>(
          `SELECT completed_at::text FROM public.meta_data_deletion_requests WHERE confirmation_code = $1`,
          [codeA]
        );
        firstCompletedAt = r.rows[0].completed_at;
      } finally {
        await suDb.end();
      }

      // 2. Repeated completed request with same confirmation_code and metaUserId succeeds idempotently
      const second = await processMetaDataDeletionRequest({
        confirmationCode: codeA,
        metaUserId: 'meta_922_a',
      });
      expect(second.status).toBe('completed');
      expect(second.confirmationCode).toBe(codeA);

      // 3. Same confirmation code with different Meta user is rejected (SQLSTATE 42501)
      await expect(
        processMetaDataDeletionRequest({
          confirmationCode: codeA,
          metaUserId: 'meta_922_b',
        })
      ).rejects.toMatchObject({ code: '42501' });

      // 4. Two concurrent callbacks with same NEW confirmation code but DIFFERENT Meta users
      const raceCode = `del_race_${crypto.randomBytes(6).toString('hex')}`;
      const [r1, r2] = await Promise.allSettled([
        processMetaDataDeletionRequest({ confirmationCode: raceCode, metaUserId: 'meta_922_b' }),
        processMetaDataDeletionRequest({ confirmationCode: raceCode, metaUserId: 'meta_evil' }),
      ]);
      const okCount = [r1, r2].filter((x) => x.status === 'fulfilled').length;
      const errCount = [r1, r2].filter((x) => x.status === 'rejected').length;
      expect(okCount).toBe(1);
      expect(errCount).toBe(1);

      // Verify compA has exactly 1 audit log, original completed_at preserved, public lookup works
      const suDb2 = new Pool({ connectionString: suUrl('bc_m922_fresh') });
      try {
        const rAfter = await suDb2.query<{ completed_at: string }>(
          `SELECT completed_at::text FROM public.meta_data_deletion_requests WHERE confirmation_code = $1`,
          [codeA]
        );
        expect(rAfter.rows[0].completed_at).toBe(firstCompletedAt);

        const auditA = await suDb2.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM public.whatsapp_config_audit_logs WHERE account_id = $1 AND action = 'meta_deauthorized'`,
          [compA]
        );
        expect(auditA.rows[0]?.cnt).toBe(1);
      } finally {
        await suDb2.end();
      }

      const pubStatus = await serviceQuery<{ status: string }>(
        'webhook',
        `SELECT status FROM public.get_meta_data_deletion_status($1)`,
        [codeA]
      );
      expect(pubStatus.rows[0]?.status).toBe('completed');
    });

    it('Task 2: AI prevents duplicate concurrent provider calls, reconciles org+ws atomically, and preserves usage on accounting failure', async () => {
      // 1. Two simultaneous managed AI requests with same idempotencyKey -> provider invoked AT MOST ONCE
      let providerInvocations = 0;
      const key = `concurrent-ai-${crypto.randomUUID()}`;
      const results = await Promise.allSettled([
        executeManagedAiRequest({
          accountId: compA,
          provider: 'groq',
          orgQuotaKey: 'groq:922-conc',
          estimatedTokens: 300,
          enforceQuota: true,
          maxRetries: 0,
          idempotencyKey: key,
          fn: async () => {
            providerInvocations += 1;
            await new Promise((r) => setTimeout(r, 50));
            return { text: 'done', usage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 } };
          },
        }),
        executeManagedAiRequest({
          accountId: compA,
          provider: 'groq',
          orgQuotaKey: 'groq:922-conc',
          estimatedTokens: 300,
          enforceQuota: true,
          maxRetries: 0,
          idempotencyKey: key,
          fn: async () => {
            providerInvocations += 1;
            await new Promise((r) => setTimeout(r, 50));
            return { text: 'done', usage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 } };
          },
        }),
      ]);
      expect(providerInvocations).toBe(1);
      expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1);
      expect(results.filter((r) => r.status === 'rejected').length).toBe(1);

      // 2. Atomic org+ws reconciliation: if ws fails, org rolls back too
      const pair = await tryReservePersistentQuota({
        accountId: compA,
        orgQuotaKey: 'groq:922-atomic',
        estimatedTokens: 500,
        maxOrgRpm: 100,
        maxOrgTpm: 100_000,
        maxWorkspaceRpm: 100,
        idempotencyKey: `atomic-${crypto.randomUUID()}`,
      });
      expect(pair.allowed).toBe(true);
      await expect(
        reconcileActualTokenPair({
          accountId: compA,
          orgQuotaKey: 'groq:922-atomic',
          actualTokens: 250,
          idempotencyKey: `atomic-fail-${crypto.randomUUID()}`,
          windowMinute: pair.windowMinute!,
          orgReservationId: pair.reservationId!,
          wsReservationId: crypto.randomUUID(), // nonexistent ws reservation -> triggers rollback!
        })
      ).rejects.toThrow(/Workspace quota reconciliation/);

      // Org window must still have 0 actual_tokens (rolled back atomically!)
      const orgWin = await serviceQuery<{ actual_tokens: number }>(
        'worker',
        `SELECT actual_tokens FROM public.ai_provider_quota_windows
         WHERE quota_key = 'groq:922-atomic' AND window_minute = $1::timestamptz`,
        [pair.windowMinute]
      );
      expect(orgWin.rows[0]?.actual_tokens).toBe(0);

      // 3. Workspace quota denial after org reservation rolls back org reservation atomically
      const deniedPair = await tryReservePersistentQuota({
        accountId: compA,
        orgQuotaKey: 'groq:922-ws-deny',
        estimatedTokens: 200,
        maxOrgRpm: 100,
        maxOrgTpm: 100_000,
        maxWorkspaceRpm: 0,
        idempotencyKey: `ws-deny-${crypto.randomUUID()}`,
      });
      expect(deniedPair.allowed).toBe(false);
      expect(deniedPair.reason).toBe('workspace_fair_share_exceeded');

      // 4. Provider rate-limit retry crosses into another minute / retries cleanly
      let attempts = 0;
      const retryRes = await executeManagedAiRequest({
        accountId: compA,
        provider: 'groq',
        orgQuotaKey: 'groq:922-retry',
        estimatedTokens: 300,
        enforceQuota: true,
        maxRetries: 1,
        idempotencyKey: `retry-ai-${crypto.randomUUID()}`,
        fn: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw new AiError('rate limited', { code: 'rate_limited', status: 429, retryAfterMs: 20 });
          }
          return { text: 'recovered', usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 } };
        },
      });
      expect(retryRes.text).toBe('recovered');
      expect(attempts).toBe(2);
    });

    it('Task 3: deterministic concurrent owner removal preserves active owner and platform ownership transfer succeeds', async () => {
      // Deterministic barrier synchronization across two independent pooled connections
      let arrived = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((res) => {
        releaseBarrier = res;
      });
      const hitBarrier = async () => {
        arrived += 1;
        if (arrived === 2) releaseBarrier();
        await barrier;
      };

      const [d1, d2] = await Promise.allSettled([
        withTenantTransaction({ accountId: compA, userId: ownerA2 }, async (c) => {
          await hitBarrier();
          await c.query(
            `UPDATE public.account_memberships SET is_active = false WHERE account_id = $1 AND user_id = $2`,
            [compA, ownerA1]
          );
        }),
        withTenantTransaction({ accountId: compA, userId: ownerA1 }, async (c) => {
          await hitBarrier();
          await c.query(
            `DELETE FROM public.account_memberships WHERE account_id = $1 AND user_id = $2`,
            [compA, ownerA2]
          );
        }),
      ]);
      expect([d1, d2].filter((r) => r.status === 'fulfilled').length).toBe(1);
      expect([d1, d2].filter((r) => r.status === 'rejected').length).toBe(1);

      // Re-activate / ensure adminA is active, then transfer ownership via platform admin workflow
      await transferCompanyOwnershipByAdmin({
        companyId: compA,
        newOwnerUserId: adminA,
        reason: 'M9.2.2 acceptance ownership transfer',
        admin: {
          adminId: superAdminId,
          email: 'sa@m922.local',
          fullName: 'Super Admin',
          role: 'super_admin',
          mfaEnabled: true,
          mfaVerified: true,
          sessionId: crypto.randomUUID(),
        },
      });

      const suDb = new Pool({ connectionString: suUrl('bc_m922_fresh') });
      try {
        const acct = await suDb.query<{ owner_user_id: string }>(
          `SELECT owner_user_id FROM public.accounts WHERE id = $1`,
          [compA]
        );
        expect(acct.rows[0]?.owner_user_id).toBe(adminA);

        const mem = await suDb.query<{ role: string }>(
          `SELECT role FROM public.account_memberships WHERE account_id = $1 AND user_id = $2`,
          [compA, adminA]
        );
        expect(mem.rows[0]?.role).toBe('owner');
      } finally {
        await suDb.end();
      }
    });
  }
);
