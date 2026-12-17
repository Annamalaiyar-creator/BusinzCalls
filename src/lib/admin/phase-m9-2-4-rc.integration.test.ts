import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { closePool } from '@/lib/db/pool';
import { runNativeMigrations } from '@/lib/db/migrate';
import {
  classifyProviderFailure,
  executeManagedAiRequest,
  processAiAccountingOutboxBatch,
  reconcileOutboxFenced,
  releaseOutboxFenced,
  renewOutboxExecutionLease,
  tryReservePersistentQuota,
} from '@/lib/ai/request-manager';
import { AiError } from '@/lib/ai/types';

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

function waitExit(child: ChildProcess, timeoutMs = 10000): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Child process ${child.pid} did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

describe.skipIf(!hasLocalPostgres())(
  'Phase M9.2.4 Final Operational RC Corrections (O01–O06 + Real OS Child Processes)',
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

    const dbName = 'bc_m924_rc';
    const workerBin = path.resolve(process.cwd(), 'dist/worker/ai-recovery-worker.cjs');
    const suUrl = (db = dbName) => `postgresql://postgres:pg_su_pw@127.0.0.1:${port}/${db}`;
    const migUrl = (db = dbName) =>
      `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/${db}`;

    const compA = crypto.randomUUID();
    const ownerA = crypto.randomUUID();

    beforeAll(async () => {
      await closePool().catch(() => {});
      expect(fs.existsSync(workerBin)).toBe(true);
      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m924rc-pg-'));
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
      await superPool.query(`CREATE DATABASE ${dbName} OWNER businzcalls_migrator;`);

      const fresh = await runNativeMigrations({
        connectionString: migUrl(dbName),
        expectedDatabase: dbName,
      });
      expect(fresh.applied.length).toBe(35);

      process.env.DATABASE_URL = `postgresql://businzcalls_app:app_pw@127.0.0.1:${port}/${dbName}`;
      process.env.ADMIN_DATABASE_URL = `postgresql://businzcalls_admin:adm_pw@127.0.0.1:${port}/${dbName}`;
      process.env.AUTH_DATABASE_URL = `postgresql://businzcalls_auth:auth_pw@127.0.0.1:${port}/${dbName}`;
      process.env.WORKER_DATABASE_URL = `postgresql://businzcalls_worker:wrk_pw@127.0.0.1:${port}/${dbName}`;
      process.env.WEBHOOK_DATABASE_URL = `postgresql://businzcalls_webhook:whk_pw@127.0.0.1:${port}/${dbName}`;
      process.env.REQUIRE_SEPARATE_DB_ROLES = 'true';
      process.env.EXPECTED_DATABASE_NAME = dbName;

      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        await dbPool.query(
          `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'oa@m924rc.test', 'x')`,
          [ownerA]
        );
        await dbPool.query(
          `INSERT INTO public.accounts (id, name, owner_user_id, status, access_type)
           VALUES ($1, 'M924RC Co', $2, 'active', 'paid')`,
          [compA, ownerA]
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

    it('O01: stale executeManagedAiRequest cannot release reservations after claim supersession', async () => {
      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        const baseMs = Math.floor(Date.now() / 60_000) * 60_000 + 10_000;
        const win = new Date(Math.floor(baseMs / 60_000) * 60_000).toISOString();
        const orgKey = `o01:${crypto.randomUUID()}`;
        const idemKey = `o01-key:${crypto.randomUUID()}`;

        await expect(
          executeManagedAiRequest({
            accountId: compA,
            provider: 'mock',
            orgQuotaKey: orgKey,
            idempotencyKey: idemKey,
            estimatedTokens: 300,
            maxRetries: 0,
            enforceQuota: true,
            waitOnQuota: false,
            now: () => baseMs,
            fn: async () => {
              // Supersede execution claim mid-flight
              await dbPool.query(
                `UPDATE public.ai_accounting_outbox
                 SET claim_token = gen_random_uuid(), version = version + 1, worker_id = 'other-worker'
                 WHERE idempotency_key = $1`,
                [idemKey]
              );
              throw new AiError('bad key', { code: 'invalid_key', status: 401 });
            },
          })
        ).rejects.toMatchObject({ code: 'invalid_key' });

        // Quota window MUST still hold the 1 request / 300 reserved tokens (stale release blocked!)
        const winRow = await dbPool.query<{ request_count: number; reserved_tokens: number }>(
          `SELECT request_count, reserved_tokens FROM public.ai_provider_quota_windows
           WHERE quota_key = $1 AND window_minute = $2::timestamptz`,
          [orgKey, win]
        );
        expect(winRow.rows[0]).toEqual({ request_count: 1, reserved_tokens: 300 });
        const outRow = await dbPool.query<{ worker_id: string; accounting_status: string }>(
          `SELECT worker_id, accounting_status FROM public.ai_accounting_outbox WHERE idempotency_key = $1`,
          [idemKey]
        );
        expect(outRow.rows[0]).toEqual({ worker_id: 'other-worker', accounting_status: 'reserved' });
      } finally {
        await dbPool.end();
      }
    });

    it('O02, O04 & O06: expired-but-unsuperseded leases fail closed, generic 400/403/404 are uncertain, and mismatched release is rejected', async () => {
      // O04 classification
      expect(classifyProviderFailure(new AiError('bad', { code: 'http_error', status: 400 }))).toBe('uncertain');
      expect(classifyProviderFailure(new AiError('forb', { code: 'http_error', status: 403 }))).toBe('uncertain');
      expect(classifyProviderFailure(new AiError('miss', { code: 'http_error', status: 404 }))).toBe('uncertain');
      expect(classifyProviderFailure(new AiError('auth', { code: 'invalid_key', status: 401 }))).toBe('failed_before_charge');
      expect(classifyProviderFailure(new AiError('rate', { code: 'rate_limited', status: 429 }))).toBe('failed_before_charge');

      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        const baseMs = Math.floor(Date.now() / 60_000) * 60_000 + 20_000;
        const win = new Date(Math.floor(baseMs / 60_000) * 60_000).toISOString();
        const orgKey = `o02:${crypto.randomUUID()}`;
        const idemKey = `o02-key:${crypto.randomUUID()}`;

        await tryReservePersistentQuota({
          accountId: compA,
          orgQuotaKey: orgKey,
          estimatedTokens: 200,
          maxOrgRpm: 10,
          maxOrgTpm: 10_000,
          maxWorkspaceRpm: 10,
          idempotencyKey: idemKey,
          now: () => baseMs,
        });

        // Expired claim WITHOUT any other worker reclaiming it
        const tok = crypto.randomUUID();
        const expRow = await dbPool.query<{ version: string }>(
          `UPDATE public.ai_accounting_outbox
           SET worker_id = 'expired-w', claim_token = $2::uuid, version = version + 1,
               lease_expires_at = now() - interval '1 second'
           WHERE idempotency_key = $1
           RETURNING version::text`,
          [idemKey, tok]
        );
        const expFence = { claimToken: tok, version: Number(expRow.rows[0]!.version) };

        expect(await renewOutboxExecutionLease(idemKey, expFence)).toBe(false);
        expect(await reconcileOutboxFenced({ idempotencyKey: idemKey, fence: expFence, actualTokens: 150 })).toEqual({
          outcome: 'fenced',
        });
        expect(await releaseOutboxFenced({ idempotencyKey: idemKey, fence: expFence })).toEqual({
          outcome: 'fenced',
        });

        const winRow = await dbPool.query<{ request_count: number; reserved_tokens: number }>(
          `SELECT request_count, reserved_tokens FROM public.ai_provider_quota_windows
           WHERE quota_key = $1 AND window_minute = $2::timestamptz`,
          [orgKey, win]
        );
        expect(winRow.rows[0]).toEqual({ request_count: 1, reserved_tokens: 200 });

        // O06: Mismatched reservation identity inside releaseOutboxFenced throws without mutation
        await dbPool.query(
          `UPDATE public.ai_accounting_outbox
           SET org_quota_key = 'mismatched:key', lease_expires_at = now() + interval '60 seconds'
           WHERE idempotency_key = $1`,
          [idemKey]
        );
        await expect(releaseOutboxFenced({ idempotencyKey: idemKey, fence: expFence })).rejects.toThrow(
          /identity mismatch/i
        );
      } finally {
        await dbPool.end();
      }
    });

    it('O03: preserves actual 600 tokens over 200 estimate when settlement is deferred to recovery', async () => {
      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        const baseMs = Math.floor(Date.now() / 60_000) * 60_000 + 25_000;
        const win = new Date(Math.floor(baseMs / 60_000) * 60_000).toISOString();
        const orgKey = `o03:${crypto.randomUUID()}`;
        const idemKey = `o03-key:${crypto.randomUUID()}`;

        await tryReservePersistentQuota({
          accountId: compA,
          orgQuotaKey: orgKey,
          estimatedTokens: 200,
          maxOrgRpm: 10,
          maxOrgTpm: 10_000,
          maxWorkspaceRpm: 10,
          idempotencyKey: idemKey,
          now: () => baseMs,
        });
        await dbPool.query(
          `UPDATE public.ai_accounting_outbox
           SET provider_outcome = 'succeeded', accounting_status = 'accounting_pending',
               actual_tokens = 600, usage_source = 'actual', next_retry_at = now() - interval '1 second'
           WHERE idempotency_key = $1`,
          [idemKey]
        );
        const rec = await processAiAccountingOutboxBatch('o03-worker', { limit: 5 });
        expect(rec.reconciled).toBe(1);

        const winRow = await dbPool.query<{ request_count: number; actual_tokens: number }>(
          `SELECT request_count, actual_tokens FROM public.ai_provider_quota_windows
           WHERE quota_key = $1 AND window_minute = $2::timestamptz`,
          [orgKey, win]
        );
        expect(winRow.rows[0]).toEqual({ request_count: 1, actual_tokens: 600 });
      } finally {
        await dbPool.end();
      }
    });

    it('O05: compiled standalone dist/worker/ai-recovery-worker.cjs runs as real OS child processes', async () => {
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: 'production',
        REQUIRE_SEPARATE_DB_ROLES: 'true',
        WORKER_DATABASE_URL: process.env.WORKER_DATABASE_URL!,
        EXPECTED_DATABASE_NAME: dbName,
        AI_RECOVERY_INTERVAL_MS: '100',
        AI_RECOVERY_BATCH_SIZE: '5',
      };

      // 1. Disabled exits 0
      const dis = spawn(process.execPath, [workerBin], {
        env: { ...baseEnv, AI_RECOVERY_WORKER_ENABLED: 'false' },
        stdio: 'ignore',
      });
      expect(await waitExit(dis)).toBe(0);

      // 2. Wrong database exits non-zero
      const badDb = spawn(process.execPath, [workerBin], {
        env: { ...baseEnv, AI_RECOVERY_WORKER_ENABLED: 'true', EXPECTED_DATABASE_NAME: 'wrong_db' },
        stdio: 'ignore',
      });
      expect(await waitExit(badDb)).not.toBe(0);

      // 3. Wrong role (app instead of worker) exits non-zero
      const badRole = spawn(process.execPath, [workerBin], {
        env: {
          ...baseEnv,
          AI_RECOVERY_WORKER_ENABLED: 'true',
          WORKER_DATABASE_URL: process.env.DATABASE_URL!,
        },
        stdio: 'ignore',
      });
      expect(await waitExit(badRole)).not.toBe(0);

      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      const makePending = async (actual: number) => {
        const baseMs = Math.floor(Date.now() / 60_000) * 60_000 + 30_000;
        const orgKey = `o05:${crypto.randomUUID()}`;
        const idemKey = `o05-key:${crypto.randomUUID()}`;
        await tryReservePersistentQuota({
          accountId: compA,
          orgQuotaKey: orgKey,
          estimatedTokens: 200,
          maxOrgRpm: 10,
          maxOrgTpm: 10_000,
          maxWorkspaceRpm: 10,
          idempotencyKey: idemKey,
          now: () => baseMs,
        });
        await dbPool.query(
          `UPDATE public.ai_accounting_outbox
           SET provider_outcome = 'succeeded', accounting_status = 'accounting_pending',
               actual_tokens = $2, usage_source = 'actual', next_retry_at = now() - interval '1 second'
           WHERE idempotency_key = $1`,
          [idemKey, actual]
        );
        return { orgKey, idemKey };
      };
      const waitReconciled = async (idemKey: string) => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const r = await dbPool.query<{ accounting_status: string }>(
            `SELECT accounting_status FROM public.ai_accounting_outbox WHERE idempotency_key = $1`,
            [idemKey]
          );
          if (r.rows[0]?.accounting_status === 'reconciled') return true;
          await new Promise((res) => setTimeout(res, 60));
        }
        return false;
      };

      try {
        // 4. Start worker-1 -> remains alive -> processes pending record -> SIGTERM clean exit
        const w1 = spawn(process.execPath, [workerBin], {
          env: { ...baseEnv, AI_RECOVERY_WORKER_ENABLED: 'true', AI_RECOVERY_WORKER_ID: 'os-w1' },
          stdio: 'ignore',
        });
        await new Promise((r) => setTimeout(r, 250));
        expect(w1.exitCode).toBeNull();
        const r1 = await makePending(600);
        expect(await waitReconciled(r1.idemKey)).toBe(true);
        w1.kill('SIGTERM');
        expect(await waitExit(w1)).toBe(0);

        // 5. Create record while stopped, then launch TWO concurrent OS worker processes
        const r2 = await makePending(333);
        const w2a = spawn(process.execPath, [workerBin], {
          env: { ...baseEnv, AI_RECOVERY_WORKER_ENABLED: 'true', AI_RECOVERY_WORKER_ID: 'os-w2a' },
          stdio: 'ignore',
        });
        const w2b = spawn(process.execPath, [workerBin], {
          env: { ...baseEnv, AI_RECOVERY_WORKER_ENABLED: 'true', AI_RECOVERY_WORKER_ID: 'os-w2b' },
          stdio: 'ignore',
        });
        expect(await waitReconciled(r2.idemKey)).toBe(true);
        w2a.kill('SIGTERM');
        w2b.kill('SIGTERM');
        expect(await waitExit(w2a)).toBe(0);
        expect(await waitExit(w2b)).toBe(0);

        // Confirm exact single accounting (no double-count)
        const winR2 = await dbPool.query<{ request_count: number; actual_tokens: number }>(
          `SELECT request_count, actual_tokens FROM public.ai_provider_quota_windows WHERE quota_key = $1`,
          [r2.orgKey]
        );
        expect(winR2.rows[0]).toEqual({ request_count: 1, actual_tokens: 333 });
      } finally {
        await dbPool.end();
      }
    }, 30_000);
  }
);
