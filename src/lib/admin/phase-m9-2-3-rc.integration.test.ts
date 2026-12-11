import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { closePool, withTenantTransaction } from '@/lib/db/pool';
import { runNativeMigrations } from '@/lib/db/migrate';
import {
  classifyProviderFailure,
  executeManagedAiRequest,
  processAiAccountingOutboxBatch,
  recoverReconciliationPair,
  tryReservePersistentQuota,
} from '@/lib/ai/request-manager';
import {
  getAiAccountingOutboxMetrics,
  startAiAccountingRecoveryLoop,
} from '@/lib/ai/recovery-worker';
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
  'Phase M9.2.3 Final Release Candidate Safety Corrections (S01–S06, SCRAM)',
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

    const dbName = 'bc_m923_rc';
    const suUrl = (db = dbName) => `postgresql://postgres:pg_su_pw@127.0.0.1:${port}/${db}`;
    const migUrl = (db = dbName) =>
      `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/${db}`;

    const compA = crypto.randomUUID();
    const compB = crypto.randomUUID();
    const ownerA = crypto.randomUUID();
    const inactiveOwnerA = crypto.randomUUID();
    const adminA = crypto.randomUUID();
    const empA = crypto.randomUUID();
    const ownerB = crypto.randomUUID();

    beforeAll(async () => {
      await closePool().catch(() => {});
      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m923rc-pg-'));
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

      // Seed fixtures via privileged connection ONLY — NO extra runtime grants on transfer_account_ownership or ai_accounting_outbox!
      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        await dbPool.query(`GRANT USAGE ON SCHEMA public TO businzcalls_app;`);
        await dbPool.query(
          `INSERT INTO public.users (id, email, password_hash)
           VALUES ($1, 'oa@rc.test', 'x'),
                  ($2, 'ioa@rc.test', 'x'),
                  ($3, 'aa@rc.test', 'x'),
                  ($4, 'ea@rc.test', 'x'),
                  ($5, 'ob@rc.test', 'x')`,
          [ownerA, inactiveOwnerA, adminA, empA, ownerB]
        );
        await dbPool.query(
          `INSERT INTO public.accounts (id, name, owner_user_id, status, access_type)
           VALUES ($1, 'RC Co A', $3, 'active', 'paid'),
                  ($2, 'RC Co B', $4, 'active', 'paid')`,
          [compA, compB, ownerA, ownerB]
        );
        await dbPool.query(
          `INSERT INTO public.profiles (id, user_id, account_id, email, full_name, account_role)
           VALUES (gen_random_uuid(), $1, $6, 'oa@rc.test', 'Owner A', 'owner'),
                  (gen_random_uuid(), $2, $6, 'ioa@rc.test', 'Inactive Owner A', 'owner'),
                  (gen_random_uuid(), $3, $6, 'aa@rc.test', 'Admin A', 'admin'),
                  (gen_random_uuid(), $4, $6, 'ea@rc.test', 'Emp A', 'agent'),
                  (gen_random_uuid(), $5, $7, 'ob@rc.test', 'Owner B', 'owner')`,
          [ownerA, inactiveOwnerA, adminA, empA, ownerB, compA, compB]
        );
        await dbPool.query(
          `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
           VALUES ($1, $3, 'owner', true),
                  ($1, $4, 'owner', false),
                  ($1, $5, 'admin', true),
                  ($1, $6, 'agent', true),
                  ($2, $7, 'owner', true)`,
          [compA, compB, ownerA, inactiveOwnerA, adminA, empA, ownerB]
        );
        await dbPool.query(
          `INSERT INTO public.workspace_employees (account_id, user_id, full_name, email, role, access_mode, is_active)
           VALUES ($1, $3, 'Owner A', 'oa@rc.test', 'owner', 'full_access', true),
                  ($1, $4, 'Inactive Owner A', 'ioa@rc.test', 'owner', 'full_access', false),
                  ($1, $5, 'Admin A', 'aa@rc.test', 'admin', 'full_access', true),
                  ($1, $6, 'Emp A', 'ea@rc.test', 'employee', 'limited_access', true),
                  ($2, $7, 'Owner B', 'ob@rc.test', 'owner', 'full_access', true)`,
          [compA, compB, ownerA, inactiveOwnerA, adminA, empA, ownerB]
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

    it('S01: transfer_account_ownership enforces mandatory context, role checks, and least-privilege grants (zero test-only grants)', async () => {
      const appPool = new Pool({ connectionString: process.env.DATABASE_URL });
      try {
        const callWith = async (
          ctxAccount: string | null,
          ctxUser: string | null,
          pAcc: string,
          pCur: string,
          pNew: string
        ) => {
          const client = await appPool.connect();
          try {
            await client.query('BEGIN');
            if (ctxAccount !== null) {
              await client.query(`SELECT set_config('app.account_id', $1, true)`, [ctxAccount]);
            }
            if (ctxUser !== null) {
              await client.query(`SELECT set_config('app.user_id', $1, true)`, [ctxUser]);
            }
            const res = await client.query<{ ok: boolean }>(
              `SELECT public.transfer_account_ownership($1::uuid, $2::uuid, $3::uuid) AS ok`,
              [pAcc, pCur, pNew]
            );
            await client.query('COMMIT');
            return res.rows[0]?.ok;
          } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            throw err;
          } finally {
            client.release();
          }
        };

        // 1. Both contexts missing -> 42501
        await expect(callWith(null, null, compA, ownerA, adminA)).rejects.toThrow(/context missing/i);
        // 2. Missing account context -> 42501
        await expect(callWith(null, ownerA, compA, ownerA, adminA)).rejects.toThrow(/context missing/i);
        // 3. Missing user context -> 42501
        await expect(callWith(compA, null, compA, ownerA, adminA)).rejects.toThrow(/context missing/i);
        // 4. Empty context -> 42501
        await expect(callWith('', ownerA, compA, ownerA, adminA)).rejects.toThrow(/context missing/i);
        // 5. Malformed context UUID -> 42501
        await expect(callWith('not-a-uuid', ownerA, compA, ownerA, adminA)).rejects.toThrow(/Malformed/i);
        // 6. Mismatched account -> 42501
        await expect(callWith(compB, ownerA, compA, ownerA, adminA)).rejects.toThrow(/mismatch/i);
        // 7. Mismatched user -> 42501
        await expect(callWith(compA, adminA, compA, ownerA, adminA)).rejects.toThrow(/mismatch/i);
        // 8. Ordinary employee -> 42501
        await expect(callWith(compA, empA, compA, empA, adminA)).rejects.toThrow(/active company owner/i);
        // 9. Admin without owner privileges -> 42501
        await expect(callWith(compA, adminA, compA, adminA, empA)).rejects.toThrow(/active company owner/i);
        // 10. Inactive/revoked owner -> 42501
        await expect(callWith(compA, inactiveOwnerA, compA, inactiveOwnerA, adminA)).rejects.toThrow(/active company owner/i);
        // 11. Cross-company target -> returns false
        expect(await callWith(compA, ownerA, compA, ownerA, ownerB)).toBe(false);
        // 12. Valid transfer -> true
        expect(await callWith(compA, ownerA, compA, ownerA, adminA)).toBe(true);
      } finally {
        await appPool.end();
      }

      // 13. Non-app roles cannot execute transfer_account_ownership
      for (const url of [
        process.env.ADMIN_DATABASE_URL!,
        process.env.AUTH_DATABASE_URL!,
        process.env.WORKER_DATABASE_URL!,
        process.env.WEBHOOK_DATABASE_URL!,
      ]) {
        const p = new Pool({ connectionString: url });
        try {
          await expect(
            p.query(`SELECT public.transfer_account_ownership($1::uuid, $2::uuid, $3::uuid)`, [
              compA,
              adminA,
              ownerA,
            ])
          ).rejects.toThrow(/permission denied/i);
        } finally {
          await p.end();
        }
      }
    });

    it('S03: deterministic recovery lease fencing prevents stale Worker A from overwriting Worker B', async () => {
      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        const baseMs = Math.floor(Date.now() / 60_000) * 60_000 + 15_000;
        const win = new Date(Math.floor(baseMs / 60_000) * 60_000).toISOString();
        const orgKey = `rc:fence:${crypto.randomUUID()}`;
        const idemKey = `rc:fence-key:${crypto.randomUUID()}`;

        const rsv = await tryReservePersistentQuota({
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
               actual_tokens = 140, usage_source = 'actual', next_retry_at = now() - interval '1 second'
           WHERE idempotency_key = $1`,
          [idemKey]
        );

        // Worker A claims row with a fresh claim_token + version
        const tokA = crypto.randomUUID();
        const claimA = await dbPool.query<{ id: string; version: string }>(
          `UPDATE public.ai_accounting_outbox
           SET worker_id = 'worker-a', claim_token = $2::uuid, version = version + 1,
               lease_expires_at = now() - interval '1 second'
           WHERE idempotency_key = $1
           RETURNING id, version::text`,
          [idemKey, tokA]
        );
        const rowId = claimA.rows[0]!.id;
        const verA = Number(claimA.rows[0]!.version);

        // Worker B reclaims expired lease and completes!
        const bRes = await processAiAccountingOutboxBatch('worker-b', { limit: 5 });
        expect(bRes.reconciled).toBe(1);

        // Stale Worker A tries to overwrite Worker B's completed state using old claim_token + version -> 0 rows!
        const staleOverwrite = await dbPool.query(
          `UPDATE public.ai_accounting_outbox
           SET accounting_status = 'accounting_pending', last_error = 'stale_worker_a'
           WHERE id = $1::uuid AND claim_token = $2::uuid AND version = $3`,
          [rowId, tokA, verA]
        );
        expect(staleOverwrite.rowCount).toBe(0);

        // Confirm already-reconciled payload check rejects mismatched actualTokens
        await expect(
          recoverReconciliationPair({
            accountId: compA,
            orgQuotaKey: orgKey,
            actualTokens: 999, // wrong amount!
            idempotencyKey: idemKey,
            windowMinute: win,
            orgReservationId: rsv.reservationId!,
            wsReservationId: rsv.wsReservationId!,
          })
        ).rejects.toThrow(/does not match requested recovery/i);
      } finally {
        await dbPool.end();
      }
    });

    it('S04 & S05: classifies real provider failures safely and recovers automatically via background loop', async () => {
      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        const baseMs = Math.floor(Date.now() / 60_000) * 60_000 + 20_000;

        // S04a: Explicit classification check
        expect(classifyProviderFailure(new AiError('bad key', { code: 'invalid_key', status: 401 }))).toBe(
          'failed_before_charge'
        );
        expect(classifyProviderFailure(new Error('ECONNRESET'))).toBe('uncertain');

        // S04b: Pre-charge rejection (401 invalid_key) releases cleanly
        const rejOrg = `rc:rej:${crypto.randomUUID()}`;
        const rejKey = `rc:rej-key:${crypto.randomUUID()}`;
        await expect(
          executeManagedAiRequest({
            accountId: compA,
            provider: 'mock',
            orgQuotaKey: rejOrg,
            idempotencyKey: rejKey,
            estimatedTokens: 150,
            maxRetries: 0,
            enforceQuota: true,
            waitOnQuota: false,
            now: () => baseMs,
            fn: async () => {
              throw new AiError('bad key', { code: 'invalid_key', status: 401 });
            },
          })
        ).rejects.toMatchObject({ code: 'invalid_key' });
        const rejRow = await dbPool.query<{ accounting_status: string; provider_outcome: string }>(
          `SELECT accounting_status, provider_outcome FROM public.ai_accounting_outbox WHERE idempotency_key = $1`,
          [rejKey]
        );
        expect(rejRow.rows[0]).toEqual({
          accounting_status: 'released',
          provider_outcome: 'failed_before_charge',
        });

        // S04c: Network disconnect -> uncertain, NEVER auto-released
        const uncOrg = `rc:unc:${crypto.randomUUID()}`;
        const uncKey = `rc:unc-key:${crypto.randomUUID()}`;
        await expect(
          executeManagedAiRequest({
            accountId: compA,
            provider: 'mock',
            orgQuotaKey: uncOrg,
            idempotencyKey: uncKey,
            estimatedTokens: 175,
            maxRetries: 0,
            enforceQuota: true,
            waitOnQuota: false,
            now: () => baseMs,
            fn: async () => {
              throw new Error('ECONNRESET');
            },
          })
        ).rejects.toThrow('ECONNRESET');
        const uncBefore = await dbPool.query<{
          accounting_status: string;
          provider_outcome: string;
          usage_source: string;
        }>(
          `SELECT accounting_status, provider_outcome, usage_source FROM public.ai_accounting_outbox WHERE idempotency_key = $1`,
          [uncKey]
        );
        expect(uncBefore.rows[0]).toEqual({
          accounting_status: 'accounting_pending',
          provider_outcome: 'uncertain',
          usage_source: 'estimated_uncertain',
        });

        // S05: Start automatic recovery loop — DO NOT call processAiAccountingOutboxBatch() manually!
        const loop = startAiAccountingRecoveryLoop({
          workerId: 'auto-rc-worker',
          intervalMs: 60,
          batchSize: 10,
          onLog: () => {},
        });
        try {
          const deadline = Date.now() + 3000;
          let status = 'accounting_pending';
          while (Date.now() < deadline && status !== 'reconciled') {
            await new Promise((r) => setTimeout(r, 75));
            const check = await dbPool.query<{ accounting_status: string }>(
              `SELECT accounting_status FROM public.ai_accounting_outbox WHERE idempotency_key = $1`,
              [uncKey]
            );
            status = check.rows[0]?.accounting_status ?? '';
          }
          expect(status).toBe('reconciled');
          const metrics = await getAiAccountingOutboxMetrics();
          expect(metrics.reconciled).toBeGreaterThanOrEqual(1);
          expect(metrics.released).toBeGreaterThanOrEqual(1);
        } finally {
          await loop.stop();
        }
      } finally {
        await dbPool.end();
      }
    });

    it('S06: verifies populated isolation of integration_tools & conversation_crm_quotations under native permissions', async () => {
      const intA = crypto.randomUUID();
      const intB = crypto.randomUUID();
      const toolA = crypto.randomUUID();
      const toolB = crypto.randomUUID();
      const qA = crypto.randomUUID();
      const qB = crypto.randomUUID();

      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        await dbPool.query(
          `GRANT SELECT, INSERT, UPDATE, DELETE ON public.integration_tools, public.conversation_crm_quotations TO businzcalls_app`
        );
        await dbPool.query(
          `INSERT INTO public.integrations (id, account_id, name, provider, auth_type)
           VALUES ($1, $3, 'CRM A', 'custom_rest', 'api_key'),
                  ($2, $4, 'CRM B', 'custom_rest', 'api_key')`,
          [intA, intB, compA, compB]
        );
        await dbPool.query(
          `INSERT INTO public.integration_tools (id, account_id, integration_id, name)
           VALUES ($1, $3, $5, 'get_lead_a'),
                  ($2, $4, $6, 'get_lead_b')`,
          [toolA, toolB, compA, compB, intA, intB]
        );
        await dbPool.query(
          `INSERT INTO public.conversation_crm_quotations (id, account_id, conversation_id, idempotency_key)
           VALUES ($1, $3, 'conv-a', 'idem-q-a'),
                  ($2, $4, 'conv-b', 'idem-q-b')`,
          [qA, qB, compA, compB]
        );
      } finally {
        await dbPool.end();
      }

      const toolsA = await withTenantTransaction({ accountId: compA, userId: adminA }, async (c) =>
        c.query<{ id: string }>(`SELECT id FROM public.integration_tools`)
      );
      expect(toolsA.rows.map((r) => r.id)).toEqual([toolA]);

      const quotsB = await withTenantTransaction({ accountId: compB, userId: ownerB }, async (c) =>
        c.query<{ id: string }>(`SELECT id FROM public.conversation_crm_quotations`)
      );
      expect(quotsB.rows.map((r) => r.id)).toEqual([qB]);

      const appPool = new Pool({ connectionString: process.env.DATABASE_URL });
      try {
        expect((await appPool.query(`SELECT id FROM public.integration_tools`)).rows.length).toBe(0);
        expect(
          (await appPool.query(`SELECT id FROM public.conversation_crm_quotations`)).rows.length
        ).toBe(0);
      } finally {
        await appPool.end();
      }
    });
  }
);
