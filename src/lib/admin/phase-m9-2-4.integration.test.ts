import { execFileSync } from 'node:child_process';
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
import { startAiAccountingRecoveryLoop } from '@/lib/ai/recovery-worker';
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

describe.skipIf(!hasLocalPostgres())(
  'Phase M9.2.4 Operational Readiness & Atomic Fencing Verification (SCRAM)',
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

    const dbName = 'bc_m924';
    const suUrl = (db = dbName) => `postgresql://postgres:pg_su_pw@127.0.0.1:${port}/${db}`;
    const migUrl = (db = dbName) =>
      `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/${db}`;

    const compA = crypto.randomUUID();
    const ownerA = crypto.randomUUID();

    beforeAll(async () => {
      await closePool().catch(() => {});
      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m924-pg-'));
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
          `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'oa@m924.test', 'x')`,
          [ownerA]
        );
        await dbPool.query(
          `INSERT INTO public.accounts (id, name, owner_user_id, status, access_type)
           VALUES ($1, 'M924 Co', $2, 'active', 'paid')`,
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

    it('P1: stale worker cannot mutate quota reservations, windows, or outbox state via fenced helpers', async () => {
      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        const baseMs = Math.floor(Date.now() / 60_000) * 60_000 + 10_000;
        const win = new Date(Math.floor(baseMs / 60_000) * 60_000).toISOString();
        const orgKey = `m924:fence:${crypto.randomUUID()}`;
        const idemKey = `m924:fence-key:${crypto.randomUUID()}`;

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
               actual_tokens = 145, usage_source = 'actual', next_retry_at = now() - interval '1 second'
           WHERE idempotency_key = $1`,
          [idemKey]
        );

        // Worker A claims & expires
        const tokA = crypto.randomUUID();
        const claimA = await dbPool.query<{ version: string }>(
          `UPDATE public.ai_accounting_outbox
           SET worker_id = 'worker-a', claim_token = $2::uuid, version = version + 1,
               lease_expires_at = now() - interval '1 second'
           WHERE idempotency_key = $1
           RETURNING version::text`,
          [idemKey, tokA]
        );
        const fenceA = { claimToken: tokA, version: Number(claimA.rows[0]!.version) };

        // Worker B reclaims and completes atomically
        const bRes = await processAiAccountingOutboxBatch('worker-b', { limit: 5 });
        expect(bRes.reconciled).toBe(1);

        // Stale Worker A calls reconcileOutboxFenced -> fenced, zero quota mutation!
        expect(
          await reconcileOutboxFenced({
            idempotencyKey: idemKey,
            fence: fenceA,
            actualTokens: 999,
          })
        ).toEqual({ outcome: 'fenced' });

        // Stale Worker A calls releaseOutboxFenced -> fenced, zero quota mutation!
        expect(
          await releaseOutboxFenced({
            idempotencyKey: idemKey,
            fence: fenceA,
          })
        ).toEqual({ outcome: 'fenced' });

        // Confirm exact quota totals remain Worker B's 145 tokens (not 999, not released!)
        const winRow = await dbPool.query<{ request_count: number; actual_tokens: number }>(
          `SELECT request_count, actual_tokens FROM public.ai_provider_quota_windows WHERE quota_key = $1 AND window_minute = $2::timestamptz`,
          [orgKey, win]
        );
        expect(winRow.rows[0]).toEqual({ request_count: 1, actual_tokens: 145 });

        // Duplicate fenced release on a genuinely owned released record is idempotent
        const relOrg = `m924:rel:${crypto.randomUUID()}`;
        const relKey = `m924:rel-key:${crypto.randomUUID()}`;
        await tryReservePersistentQuota({
          accountId: compA,
          orgQuotaKey: relOrg,
          estimatedTokens: 120,
          maxOrgRpm: 10,
          maxOrgTpm: 10_000,
          maxWorkspaceRpm: 10,
          idempotencyKey: relKey,
          now: () => baseMs,
        });
        const relTok = crypto.randomUUID();
        const relClaim = await dbPool.query<{ version: string }>(
          `UPDATE public.ai_accounting_outbox
           SET worker_id = 'rel-w', claim_token = $2::uuid, version = version + 1,
               lease_expires_at = now() + interval '30 seconds'
           WHERE idempotency_key = $1
           RETURNING version::text`,
          [relKey, relTok]
        );
        const relFence = { claimToken: relTok, version: Number(relClaim.rows[0]!.version) };
        expect(await releaseOutboxFenced({ idempotencyKey: relKey, fence: relFence })).toEqual({
          outcome: 'released',
        });
        expect(await releaseOutboxFenced({ idempotencyKey: relKey, fence: relFence })).toEqual({
          outcome: 'fenced',
        });
      } finally {
        await dbPool.end();
      }
    });

    it('P2: execution lease renewal blocks provider retry after lease supersession', async () => {
      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        const baseMs = Math.floor(Date.now() / 60_000) * 60_000 + 20_000;
        const orgKey = `m924:lease:${crypto.randomUUID()}`;
        const idemKey = `m924:lease-key:${crypto.randomUUID()}`;
        let calls = 0;

        await expect(
          executeManagedAiRequest({
            accountId: compA,
            provider: 'mock',
            orgQuotaKey: orgKey,
            idempotencyKey: idemKey,
            estimatedTokens: 150,
            maxRetries: 1,
            enforceQuota: true,
            waitOnQuota: false,
            now: () => baseMs,
            fn: async () => {
              calls++;
              // Simulate another worker superseding the lease during provider call
              await dbPool.query(
                `UPDATE public.ai_accounting_outbox SET claim_token = gen_random_uuid(), version = version + 1 WHERE idempotency_key = $1`,
                [idemKey]
              );
              throw new AiError('rate limited', { code: 'rate_limited', status: 429, retryAfterMs: 10 });
            },
          })
        ).rejects.toMatchObject({ code: 'duplicate_request', status: 409 });
        expect(calls).toBe(1);

        // Renew helper returns false on stale fence
        expect(
          await renewOutboxExecutionLease(idemKey, { claimToken: crypto.randomUUID(), version: 1 })
        ).toBe(false);
      } finally {
        await dbPool.end();
      }
    });

    it('P3 & P4: tightened 4xx error classification and automatic recovery loop restart safety', async () => {
      // P3: ambiguous 408/409/422/500/network errors are ALL uncertain
      expect(classifyProviderFailure(new AiError('timeout', { code: 'timeout', status: 408 }))).toBe('uncertain');
      expect(classifyProviderFailure(new AiError('conflict', { code: 'conflict', status: 409 }))).toBe('uncertain');
      expect(classifyProviderFailure(new AiError('ambiguous', { code: 'validation', status: 422 }))).toBe('uncertain');
      expect(classifyProviderFailure(new AiError('server', { code: 'server_error', status: 500 }))).toBe('uncertain');
      expect(classifyProviderFailure(new AiError('auth', { code: 'invalid_key', status: 401 }))).toBe('failed_before_charge');
      expect(classifyProviderFailure(new AiError('rate', { code: 'rate_limited', status: 429 }))).toBe('failed_before_charge');

      // P4: start loop -> create pending -> stop -> create second pending -> restart -> both recovered
      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        const baseMs = Math.floor(Date.now() / 60_000) * 60_000 + 30_000;
        const makePending = async (tag: string) => {
          const k = `m924:auto:${tag}:${crypto.randomUUID()}`;
          await tryReservePersistentQuota({
            accountId: compA,
            orgQuotaKey: `m924:auto:${tag}:${crypto.randomUUID()}`,
            estimatedTokens: 100,
            maxOrgRpm: 10,
            maxOrgTpm: 10_000,
            maxWorkspaceRpm: 10,
            idempotencyKey: k,
            now: () => baseMs,
          });
          await dbPool.query(
            `UPDATE public.ai_accounting_outbox
             SET provider_outcome = 'succeeded', accounting_status = 'accounting_pending',
                 actual_tokens = 80, usage_source = 'actual', next_retry_at = now() - interval '1 second'
             WHERE idempotency_key = $1`,
            [k]
          );
          return k;
        };

        const waitReconciled = async (k: string) => {
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            const r = await dbPool.query<{ accounting_status: string }>(
              `SELECT accounting_status FROM public.ai_accounting_outbox WHERE idempotency_key = $1`,
              [k]
            );
            if (r.rows[0]?.accounting_status === 'reconciled') return true;
            await new Promise((res) => setTimeout(res, 50));
          }
          return false;
        };

        const loop1 = startAiAccountingRecoveryLoop({ workerId: 'm924-w1', intervalMs: 50, onLog: () => {} });
        const k1 = await makePending('1');
        expect(await waitReconciled(k1)).toBe(true);
        await loop1.stop();

        // Worker stopped: create second pending record, then restart
        const k2 = await makePending('2');
        const loop2 = startAiAccountingRecoveryLoop({ workerId: 'm924-w2', intervalMs: 50, onLog: () => {} });
        expect(await waitReconciled(k2)).toBe(true);
        await loop2.stop();
      } finally {
        await dbPool.end();
      }
    });
  }
);
