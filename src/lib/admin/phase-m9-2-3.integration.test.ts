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
  AiAccountingPendingError,
  executeManagedAiRequest,
  findStaleAiQuotaReservations,
  reconcileActualTokenPair,
  recoverReconciliationPair,
  recoverStaleAiQuotaReservation,
  releasePersistentQuotaPair,
  tryReservePersistentQuota,
} from '@/lib/ai/request-manager';
import { AiError } from '@/lib/ai/types';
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

function minuteIso(ms: number): string {
  return new Date(Math.floor(ms / 60_000) * 60_000).toISOString();
}

describe.skipIf(!hasLocalPostgres())(
  'Phase M9.2.3 Application Acceptance Closure (SCRAM + Strict Roles)',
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

    const dbName = 'bc_m923_fresh';
    const suUrl = (db = dbName) => `postgresql://postgres:pg_su_pw@127.0.0.1:${port}/${db}`;
    const migUrl = (db = dbName) =>
      `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/${db}`;

    const compA = crypto.randomUUID();
    const compB = crypto.randomUUID();
    const ownerA1 = crypto.randomUUID();
    const ownerA2 = crypto.randomUUID();
    const ownerB = crypto.randomUUID();
    const adminA = crypto.randomUUID();
    const inactiveAdminA = crypto.randomUUID();
    const orphanProfileUser = crypto.randomUUID();
    const superAdminId = crypto.randomUUID();

    const contactA = crypto.randomUUID();
    const contactB = crypto.randomUUID();
    const convA = crypto.randomUUID();
    const convB = crypto.randomUUID();
    const tagA = crypto.randomUUID();
    const tagB = crypto.randomUUID();
    const pipelineA = crypto.randomUUID();
    const pipelineB = crypto.randomUUID();
    const stageA = crypto.randomUUID();
    const stageB = crypto.randomUUID();
    const wcA = crypto.randomUUID();
    const wcB = crypto.randomUUID();
    const dealA = crypto.randomUUID();
    const dealB = crypto.randomUUID();

    beforeAll(async () => {
      await closePool().catch(() => {});
      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m923-pg-'));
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

      const freshRes = await runNativeMigrations({
        connectionString: migUrl(dbName),
        expectedDatabase: dbName,
      });
      expect(freshRes.applied.length).toBe(35);
      const repeatRes = await runNativeMigrations({
        connectionString: migUrl(dbName),
        expectedDatabase: dbName,
      });
      expect(repeatRes.applied.length).toBe(0);
      expect(repeatRes.skipped.length).toBe(35);

      process.env.DATABASE_URL = `postgresql://businzcalls_app:app_pw@127.0.0.1:${port}/${dbName}`;
      process.env.ADMIN_DATABASE_URL = `postgresql://businzcalls_admin:adm_pw@127.0.0.1:${port}/${dbName}`;
      process.env.AUTH_DATABASE_URL = `postgresql://businzcalls_auth:auth_pw@127.0.0.1:${port}/${dbName}`;
      process.env.WORKER_DATABASE_URL = `postgresql://businzcalls_worker:wrk_pw@127.0.0.1:${port}/${dbName}`;
      process.env.WEBHOOK_DATABASE_URL = `postgresql://businzcalls_webhook:whk_pw@127.0.0.1:${port}/${dbName}`;
      process.env.REQUIRE_SEPARATE_DB_ROLES = 'true';
      process.env.EXPECTED_DATABASE_NAME = dbName;

      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      // Standard least-privilege runtime table grants for populated tenant isolation tests
      await dbPool.query(`
        GRANT USAGE ON SCHEMA public TO businzcalls_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
          public.contacts, public.conversations, public.messages, public.tags,
          public.contact_tags, public.pipelines, public.pipeline_stages,
          public.whatsapp_config, public.deals, public.account_memberships,
          public.profiles, public.accounts
        TO businzcalls_app;
      `);
      await dbPool.query(
        `INSERT INTO public.platform_admins (id, email, full_name, password_hash, is_active)
         VALUES ($1, 'sa@m923.test', 'Super Admin', 'h', true)`,
        [superAdminId]
      );
      await dbPool.query(
        `INSERT INTO public.users (id, email, password_hash)
         VALUES ($1, 'o1-a@m923.test', 'x'),
                ($2, 'o2-a@m923.test', 'x'),
                ($3, 'o-b@m923.test', 'x'),
                ($4, 'adm-a@m923.test', 'x'),
                ($5, 'inact-adm-a@m923.test', 'x'),
                ($6, 'orphan@m923.test', 'x')`,
        [ownerA1, ownerA2, ownerB, adminA, inactiveAdminA, orphanProfileUser]
      );
      await dbPool.query(
        `INSERT INTO public.accounts (id, name, owner_user_id, status, access_type)
         VALUES ($1, 'M923 Co A', $2, 'active', 'paid'),
                ($3, 'M923 Co B', $4, 'active', 'paid')`,
        [compA, ownerA1, compB, ownerB]
      );
      await dbPool.query(
        `INSERT INTO public.profiles (id, user_id, account_id, email, full_name, account_role)
         VALUES (gen_random_uuid(), $1, $6, 'o1-a@m923.test', 'Owner A1', 'owner'),
                (gen_random_uuid(), $2, $6, 'o2-a@m923.test', 'Owner A2', 'owner'),
                (gen_random_uuid(), $3, $7, 'o-b@m923.test', 'Owner B', 'owner'),
                (gen_random_uuid(), $4, $6, 'adm-a@m923.test', 'Admin A', 'admin'),
                (gen_random_uuid(), $5, $6, 'inact-adm-a@m923.test', 'Inactive Admin A', 'admin'),
                (gen_random_uuid(), $8, $6, 'orphan@m923.test', 'Orphan Profile', 'admin')`,
        [ownerA1, ownerA2, ownerB, adminA, inactiveAdminA, compA, compB, orphanProfileUser]
      );
      await dbPool.query(
        `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
         VALUES ($1, $2, 'owner', true),
                ($1, $3, 'owner', true),
                ($1, $4, 'admin', true),
                ($1, $5, 'admin', false),
                ($6, $7, 'owner', true)`,
        [compA, ownerA1, ownerA2, adminA, inactiveAdminA, compB, ownerB]
      );

      // Populate multi-tenant domain records for Task 3
      await dbPool.query(
        `INSERT INTO public.whatsapp_config (id, account_id, user_id, provider_key, phone_number_id, access_token, verify_token, meta_user_id, connection_method, is_active, connection_state)
         VALUES ($1, $3, $5, 'meta_cloud', 'pn-m923-a', 'secret_tok_a', 'vt_a', 'meta_923_a', 'embedded_signup', true, 'connected'),
                ($2, $4, $6, 'meta_cloud', 'pn-m923-b', 'secret_tok_b', 'vt_b', 'meta_923_b', 'embedded_signup', true, 'connected')`,
        [wcA, wcB, compA, compB, ownerA1, ownerB]
      );
      await dbPool.query(
        `INSERT INTO public.contacts (id, account_id, user_id, phone, name)
         VALUES ($1, $2, $5, '+919000000101', 'Contact A'),
                ($3, $4, $6, '+919000000202', 'Contact B')`,
        [contactA, compA, contactB, compB, ownerA1, ownerB]
      );
      await dbPool.query(
        `INSERT INTO public.conversations (id, account_id, user_id, contact_id, whatsapp_config_id)
         VALUES ($1, $2, $5, $3, $7),
                ($4, $6, $8, $9, $10)`,
        [convA, compA, contactA, convB, ownerA1, compB, wcA, ownerB, contactB, wcB]
      );
      await dbPool.query(
        `INSERT INTO public.messages (id, conversation_id, whatsapp_config_id, sender_type, content_type, content_text, message_id)
         VALUES (gen_random_uuid(), $1, $2, 'customer', 'text', 'Hello from A', 'wamid_m923_a'),
                (gen_random_uuid(), $3, $4, 'customer', 'text', 'Hello from B', 'wamid_m923_b')`,
        [convA, wcA, convB, wcB]
      );
      await dbPool.query(
        `INSERT INTO public.tags (id, account_id, user_id, name, color)
         VALUES ($1, $2, $5, 'VIP-A', '#111111'),
                ($3, $4, $6, 'VIP-B', '#222222')`,
        [tagA, compA, tagB, compB, ownerA1, ownerB]
      );
      await dbPool.query(
        `INSERT INTO public.contact_tags (contact_id, tag_id)
         VALUES ($1, $2), ($3, $4)`,
        [contactA, tagA, contactB, tagB]
      );
      await dbPool.query(
        `INSERT INTO public.pipelines (id, account_id, user_id, name)
         VALUES ($1, $2, $5, 'Sales A'), ($3, $4, $6, 'Sales B')`,
        [pipelineA, compA, pipelineB, compB, ownerA1, ownerB]
      );
      await dbPool.query(
        `INSERT INTO public.pipeline_stages (id, pipeline_id, name, position)
         VALUES ($1, $2, 'New A', 0), ($3, $4, 'New B', 0)`,
        [stageA, pipelineA, stageB, pipelineB]
      );
      await dbPool.query(
        `INSERT INTO public.deals (id, account_id, user_id, pipeline_id, stage_id, title)
         VALUES ($1, $2, $5, $3, $4, 'Deal A'),
                ($6, $7, $10, $8, $9, 'Deal B')`,
        [dealA, compA, pipelineA, stageA, ownerA1, dealB, compB, pipelineB, stageB, ownerB]
      );
      await dbPool.end();
    });

    afterAll(async () => {
      await closePool().catch(() => {});
      Object.assign(process.env, origEnv);
      await superPool?.end().catch(() => {});
      if (pgDir) {
        try {
          execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
        } catch {
          // ignore
        }
        fs.rmSync(pgDir, { recursive: true, force: true });
      }
    });

    it('Task 2A-E: closes all AI request lifecycle defects with exact invocation and DB accounting assertions', async () => {
      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      const baseMs = Math.floor(Date.now() / 60_000) * 60_000 + 5_000;
      const win1 = minuteIso(baseMs);
      const win2 = minuteIso(baseMs + 60_000);

      // 1. Quota denial -> zero provider invocations + org rollback after ws denial
      const denialOrg = `m923:deny:${crypto.randomUUID()}`;
      let denyInvocations = 0;
      await expect(
        executeManagedAiRequest({
          accountId: compA,
          provider: 'mock',
          orgQuotaKey: denialOrg,
          idempotencyKey: `m923:deny-key:${crypto.randomUUID()}`,
          estimatedTokens: 500,
          maxOrgRpm: 1,
          maxOrgTpm: 100, // exceeds TPM immediately
          maxWorkspaceRpm: 10,
          enforceQuota: true,
          waitOnQuota: false,
          now: () => baseMs,
          fn: async () => {
            denyInvocations++;
            return { ok: true, usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 } };
          },
        })
      ).rejects.toMatchObject({ code: 'rate_limited', status: 429 });
      expect(denyInvocations).toBe(0);

      // Workspace denial rolls back org reservation atomically
      const wsDenyOrg = `m923:ws-deny:${crypto.randomUUID()}`;
      const wsDenyRes = await tryReservePersistentQuota({
        accountId: compA,
        orgQuotaKey: wsDenyOrg,
        estimatedTokens: 100,
        maxOrgRpm: 10,
        maxOrgTpm: 10_000,
        maxWorkspaceRpm: 0, // force ws denial after org reserve
        idempotencyKey: `m923:ws-deny:${crypto.randomUUID()}`,
        now: () => baseMs,
      });
      expect(wsDenyRes.allowed).toBe(false);
      expect(wsDenyRes.reason).toBe('workspace_fair_share_exceeded');
      const wsDenyWin = await dbPool.query<{ request_count: number }>(
        `SELECT request_count FROM public.ai_provider_quota_windows WHERE quota_key = $1 AND window_minute = $2::timestamptz`,
        [wsDenyOrg, win1]
      );
      expect(wsDenyWin.rows.length).toBe(0);

      // 2. Concurrent initial reservations with identical logical request identity -> 1 provider call
      const concOrg = `m923:conc:${crypto.randomUUID()}`;
      const concKey = `m923:conc-key:${crypto.randomUUID()}`;
      let concInvocations = 0;
      const concResults = await Promise.allSettled([
        executeManagedAiRequest({
          accountId: compA,
          provider: 'mock',
          orgQuotaKey: concOrg,
          idempotencyKey: concKey,
          estimatedTokens: 300,
          enforceQuota: true,
          waitOnQuota: false,
          now: () => baseMs,
          fn: async () => {
            concInvocations++;
            await new Promise((r) => setTimeout(r, 30));
            return { ok: true, usage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 } };
          },
        }),
        executeManagedAiRequest({
          accountId: compA,
          provider: 'mock',
          orgQuotaKey: concOrg,
          idempotencyKey: concKey,
          estimatedTokens: 300,
          enforceQuota: true,
          waitOnQuota: false,
          now: () => baseMs,
          fn: async () => {
            concInvocations++;
            return { ok: true, usage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 } };
          },
        }),
      ]);
      expect(concInvocations).toBe(1);
      expect(concResults.filter((r) => r.status === 'fulfilled').length).toBe(1);
      expect(concResults.filter((r) => r.status === 'rejected').length).toBe(1);

      // 3. Completed request retry with same logical key -> rejected (cannot reuse reconciled reservation), 0 extra invocations
      await expect(
        executeManagedAiRequest({
          accountId: compA,
          provider: 'mock',
          orgQuotaKey: concOrg,
          idempotencyKey: concKey,
          estimatedTokens: 300,
          enforceQuota: true,
          waitOnQuota: false,
          now: () => baseMs,
          fn: async () => {
            concInvocations++;
            return { ok: true, usage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 } };
          },
        })
      ).rejects.toThrow(/reconciled|duplicate/i);
      expect(concInvocations).toBe(1);

      // 4. Conflicting payload on same key -> rejected (SQLSTATE 22023)
      await expect(
        tryReservePersistentQuota({
          accountId: compA,
          orgQuotaKey: concOrg,
          estimatedTokens: 999, // different payload
          maxOrgRpm: 10,
          maxOrgTpm: 10_000,
          maxWorkspaceRpm: 10,
          idempotencyKey: concKey,
          now: () => baseMs,
        })
      ).rejects.toThrow();

      // 5. Concurrent quota-wait retry with same logical identity (no :retry suffix bypass)
      const waitOrg = `m923:wait:${crypto.randomUUID()}`;
      const waitKey = `m923:wait-key:${crypto.randomUUID()}`;
      let clockMs = baseMs;
      let waitInvocations = 0;
      const waitRes1 = await tryReservePersistentQuota({
        accountId: compA,
        orgQuotaKey: waitOrg,
        estimatedTokens: 200,
        maxOrgRpm: 1,
        maxOrgTpm: 10_000,
        maxWorkspaceRpm: 10,
        idempotencyKey: `m923:blocker:${crypto.randomUUID()}`,
        now: () => clockMs,
      });
      expect(waitRes1.allowed).toBe(true);
      // Pre-seed the logical key so a retry attempt sees already_reserved
      const retrySeed = await tryReservePersistentQuota({
        accountId: compA,
        orgQuotaKey: waitOrg,
        estimatedTokens: 200,
        maxOrgRpm: 10,
        maxOrgTpm: 10_000,
        maxWorkspaceRpm: 10,
        idempotencyKey: waitKey,
        now: () => clockMs,
      });
      expect(retrySeed.allowed).toBe(true);
      await expect(
        executeManagedAiRequest({
          accountId: compA,
          provider: 'mock',
          orgQuotaKey: waitOrg,
          idempotencyKey: waitKey,
          estimatedTokens: 200,
          maxOrgRpm: 1,
          maxOrgTpm: 10_000,
          maxWorkspaceRpm: 10,
          enforceQuota: true,
          waitOnQuota: true,
          maxQuotaWaitMs: 60_000,
          now: () => clockMs,
          fn: async () => {
            waitInvocations++;
            return { ok: true, usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 } };
          },
        })
      ).rejects.toMatchObject({ code: 'duplicate_request', status: 409 });
      expect(waitInvocations).toBe(0);

      // 6. Atomic reconciliation in BOTH directions:
      // 6a. Invalid org + valid ws -> throws, ws NOT reconciled
      const bothOrg = `m923:both:${crypto.randomUUID()}`;
      const bothKey = `m923:both-key:${crypto.randomUUID()}`;
      const bothRes = await tryReservePersistentQuota({
        accountId: compA,
        orgQuotaKey: bothOrg,
        estimatedTokens: 250,
        maxOrgRpm: 10,
        maxOrgTpm: 10_000,
        maxWorkspaceRpm: 10,
        idempotencyKey: bothKey,
        now: () => baseMs,
      });
      expect(bothRes.allowed).toBe(true);
      await expect(
        reconcileActualTokenPair({
          accountId: compA,
          orgQuotaKey: bothOrg,
          actualTokens: 150,
          idempotencyKey: bothKey,
          windowMinute: win1,
          orgReservationId: crypto.randomUUID(), // INVALID org
          wsReservationId: bothRes.wsReservationId!, // VALID ws
        })
      ).rejects.toThrow(/Organization quota reconciliation/i);
      const wsStatusAfterBadOrg = await dbPool.query<{ status: string }>(
        `SELECT status FROM public.ai_quota_reservations WHERE id = $1::uuid`,
        [bothRes.wsReservationId]
      );
      expect(wsStatusAfterBadOrg.rows[0]?.status).toBe('reserved');

      // 6b. Valid org + invalid ws -> throws, org NOT reconciled
      await expect(
        reconcileActualTokenPair({
          accountId: compA,
          orgQuotaKey: bothOrg,
          actualTokens: 150,
          idempotencyKey: bothKey,
          windowMinute: win1,
          orgReservationId: bothRes.reservationId!, // VALID org
          wsReservationId: crypto.randomUUID(), // INVALID ws
        })
      ).rejects.toThrow(/Workspace quota reconciliation/i);
      const orgStatusAfterBadWs = await dbPool.query<{ status: string }>(
        `SELECT status FROM public.ai_quota_reservations WHERE id = $1::uuid`,
        [bothRes.reservationId]
      );
      expect(orgStatusAfterBadWs.rows[0]?.status).toBe('reserved');

      // 7. Missing token usage -> conservative accounting retains request count + estimated tokens
      const missOrg = `m923:miss:${crypto.randomUUID()}`;
      const missKey = `m923:miss-key:${crypto.randomUUID()}`;
      await executeManagedAiRequest({
        accountId: compA,
        provider: 'mock',
        orgQuotaKey: missOrg,
        idempotencyKey: missKey,
        estimatedTokens: 420,
        enforceQuota: true,
        waitOnQuota: false,
        now: () => baseMs,
        fn: async () => ({ ok: true, usage: null }),
      });
      const missWin = await dbPool.query<{ request_count: number; actual_tokens: number }>(
        `SELECT request_count, actual_tokens FROM public.ai_provider_quota_windows WHERE quota_key = $1 AND window_minute = $2::timestamptz`,
        [missOrg, win1]
      );
      expect(missWin.rows[0]?.request_count).toBe(1);
      expect(missWin.rows[0]?.actual_tokens).toBe(420);

      // 8. Durable accounting recovery + stale reservation detection + restart recovery
      const recOrg = `m923:rec:${crypto.randomUUID()}`;
      const recKey = `m923:rec-key:${crypto.randomUUID()}`;
      const recRes = await tryReservePersistentQuota({
        accountId: compA,
        orgQuotaKey: recOrg,
        estimatedTokens: 310,
        maxOrgRpm: 10,
        maxOrgTpm: 10_000,
        maxWorkspaceRpm: 10,
        idempotencyKey: recKey,
        now: () => baseMs,
      });
      await new Promise((r) => setTimeout(r, 15));
      const staleRows = await findStaleAiQuotaReservations(0, 200);
      expect(staleRows.some((r) => r.id === recRes.reservationId)).toBe(true);
      const rec1 = await recoverReconciliationPair({
        accountId: compA,
        orgQuotaKey: recOrg,
        actualTokens: 180,
        idempotencyKey: recKey,
        windowMinute: win1,
        orgReservationId: recRes.reservationId!,
        wsReservationId: recRes.wsReservationId!,
      });
      expect(rec1).toBe('reconciled');
      const rec2 = await recoverReconciliationPair({
        accountId: compA,
        orgQuotaKey: recOrg,
        actualTokens: 180,
        idempotencyKey: recKey,
        windowMinute: win1,
        orgReservationId: recRes.reservationId!,
        wsReservationId: recRes.wsReservationId!,
      });
      expect(rec2).toBe('already_reconciled');

      // 9. Recover stale reservation conservatively with estimated tokens
      const staleOrg = `m923:stale:${crypto.randomUUID()}`;
      const staleKey = `m923:stale-key:${crypto.randomUUID()}`;
      const staleRes = await tryReservePersistentQuota({
        accountId: compA,
        orgQuotaKey: staleOrg,
        estimatedTokens: 275,
        maxOrgRpm: 10,
        maxOrgTpm: 10_000,
        maxWorkspaceRpm: 10,
        idempotencyKey: staleKey,
        now: () => baseMs,
      });
      expect(
        await recoverStaleAiQuotaReservation({
          accountId: compA,
          orgQuotaKey: staleOrg,
          idempotencyKey: staleKey,
          windowMinute: win1,
          orgReservationId: staleRes.reservationId!,
          wsReservationId: staleRes.wsReservationId!,
          estimatedTokens: 275,
          outcome: 'reconcile_estimated',
        })
      ).toBe('reconciled');

      // 10. Deterministic provider retry across a minute boundary (win1 -> win2)
      const crossOrg = `m923:cross:${crypto.randomUUID()}`;
      const crossKey = `m923:cross-key:${crypto.randomUUID()}`;
      let crossAttempts = 0;
      await executeManagedAiRequest({
        accountId: compA,
        provider: 'mock',
        orgQuotaKey: crossOrg,
        idempotencyKey: crossKey,
        estimatedTokens: 150,
        maxRetries: 2,
        enforceQuota: true,
        waitOnQuota: false,
        now: () => clockMs,
        fn: async () => {
          crossAttempts++;
          if (crossAttempts === 1) {
            clockMs = baseMs + 60_000; // cross into win2 deterministically
            throw new AiError('rate limited', { code: 'rate_limited', status: 429, retryAfterMs: 10 });
          }
          return { ok: true, usage: { promptTokens: 40, completionTokens: 60, totalTokens: 100 } };
        },
      });
      expect(crossAttempts).toBe(2);
      const crossWin1 = await dbPool.query<{ request_count: number; actual_tokens: number }>(
        `SELECT request_count, actual_tokens FROM public.ai_provider_quota_windows WHERE quota_key = $1 AND window_minute = $2::timestamptz`,
        [crossOrg, win1]
      );
      const crossWin2 = await dbPool.query<{ request_count: number }>(
        `SELECT request_count FROM public.ai_provider_quota_windows WHERE quota_key = $1 AND window_minute = $2::timestamptz`,
        [crossOrg, win2]
      );
      // Original reservation window reconciled with exact actual tokens; no phantom win2 charge
      expect(crossWin1.rows[0]?.request_count).toBe(1);
      expect(crossWin1.rows[0]?.actual_tokens).toBe(100);
      expect(crossWin2.rows.length).toBe(0);

      // 11. Release pair cleanly
      const relOrg = `m923:rel:${crypto.randomUUID()}`;
      const relKey = `m923:rel-key:${crypto.randomUUID()}`;
      const relRes = await tryReservePersistentQuota({
        accountId: compA,
        orgQuotaKey: relOrg,
        estimatedTokens: 100,
        maxOrgRpm: 10,
        maxOrgTpm: 10_000,
        maxWorkspaceRpm: 10,
        idempotencyKey: relKey,
        now: () => baseMs,
      });
      await releasePersistentQuotaPair(relRes.reservationId, relRes.wsReservationId);
      const relStatus = await dbPool.query<{ status: string }>(
        `SELECT status FROM public.ai_quota_reservations WHERE id = $1::uuid`,
        [relRes.reservationId]
      );
      expect(relStatus.rows[0]?.status).toBe('released');

      // Ensure AiAccountingPendingError class is exported and typed
      const errSample = new AiAccountingPendingError('pending', {
        accountId: compA,
        orgQuotaKey: recOrg,
        idempotencyKey: recKey,
        windowMinute: win1,
        orgReservationId: recRes.reservationId!,
        wsReservationId: recRes.wsReservationId,
        estimatedTokens: 310,
        actualTokens: 180,
        usageSource: 'actual',
        failedAt: new Date().toISOString(),
        lastError: 'simulated',
      });
      expect(errSample.code).toBe('accounting_pending');
      expect(errSample.recovery.actualTokens).toBe(180);

      await dbPool.end();
    });

    it('Task 3: enforces populated two-tenant isolation and blocks cross-tenant FK & legacy-profile escalation', async () => {
      const tenantTables = [
        'contacts',
        'conversations',
        'tags',
        'pipelines',
        'whatsapp_config',
        'deals',
      ];
      for (const tbl of tenantTables) {
        const rowsA = await withTenantTransaction({ accountId: compA, userId: ownerA1 }, async (c) =>
          c.query<{ account_id: string }>(`SELECT account_id FROM public.${tbl}`)
        );
        expect(rowsA.rows.length).toBeGreaterThan(0);
        expect(rowsA.rows.every((r) => r.account_id === compA)).toBe(true);

        const rowsB = await withTenantTransaction({ accountId: compB, userId: ownerB }, async (c) =>
          c.query<{ account_id: string }>(`SELECT account_id FROM public.${tbl}`)
        );
        expect(rowsB.rows.length).toBeGreaterThan(0);
        expect(rowsB.rows.every((r) => r.account_id === compB)).toBe(true);
      }

      // Messages isolated via conversation_id
      const msgsA = await withTenantTransaction({ accountId: compA, userId: ownerA1 }, async (c) =>
        c.query<{ conversation_id: string }>(`SELECT conversation_id FROM public.messages`)
      );
      expect(msgsA.rows.length).toBe(1);
      expect(msgsA.rows[0]?.conversation_id).toBe(convA);
      const msgsB = await withTenantTransaction({ accountId: compB, userId: ownerB }, async (c) =>
        c.query<{ conversation_id: string }>(`SELECT conversation_id FROM public.messages`)
      );
      expect(msgsB.rows.length).toBe(1);
      expect(msgsB.rows[0]?.conversation_id).toBe(convB);

      // Pipeline stages isolated via pipeline_id
      const stgA = await withTenantTransaction({ accountId: compA, userId: ownerA1 }, async (c) =>
        c.query<{ pipeline_id: string }>(`SELECT pipeline_id FROM public.pipeline_stages`)
      );
      expect(stgA.rows.length).toBe(1);
      expect(stgA.rows[0]?.pipeline_id).toBe(pipelineA);
      const stgB = await withTenantTransaction({ accountId: compB, userId: ownerB }, async (c) =>
        c.query<{ pipeline_id: string }>(`SELECT pipeline_id FROM public.pipeline_stages`)
      );
      expect(stgB.rows.length).toBe(1);
      expect(stgB.rows[0]?.pipeline_id).toBe(pipelineB);

      // Contact-tags isolated via contact_id
      const ctA = await withTenantTransaction({ accountId: compA, userId: ownerA1 }, async (c) =>
        c.query<{ contact_id: string; tag_id: string }>(`SELECT contact_id, tag_id FROM public.contact_tags`)
      );
      expect(ctA.rows.length).toBe(1);
      expect(ctA.rows[0]?.contact_id).toBe(contactA);
      expect(ctA.rows[0]?.tag_id).toBe(tagA);

      // Cross-tenant FK link denied (contactA + tagB)
      await expect(
        withTenantTransaction({ accountId: compA, userId: ownerA1 }, async (c) =>
          c.query(
            `INSERT INTO public.contact_tags (contact_id, tag_id) VALUES ($1, $2)`,
            [contactA, tagB]
          )
        )
      ).rejects.toThrow();

      // Missing tenant context exposes 0 rows from contacts
      const appPool = new Pool({ connectionString: process.env.DATABASE_URL });
      const noCtx = await appPool.query(`SELECT id FROM public.contacts`);
      expect(noCtx.rows.length).toBe(0);
      await appPool.end();

      // Inactive admin cannot insert a new membership
      await expect(
        withTenantTransaction(
          { accountId: compA, userId: inactiveAdminA },
          async (c) =>
            c.query(
              `INSERT INTO public.account_memberships (account_id, user_id, role, is_active) VALUES ($1, $2, 'member', true)`,
              [compA, crypto.randomUUID()]
            )
        )
      ).rejects.toThrow();

      // Orphan profile with legacy account_role='admin' and NO membership cannot insert membership
      await expect(
        withTenantTransaction(
          { accountId: compA, userId: orphanProfileUser },
          async (c) =>
            c.query(
              `INSERT INTO public.account_memberships (account_id, user_id, role, is_active) VALUES ($1, $2, 'member', true)`,
              [compA, crypto.randomUUID()]
            )
        )
      ).rejects.toThrow();
    });

    it('Task 4: platform ownership transfer consistency and deterministic concurrent owner removal', async () => {
      const transferTarget = crypto.randomUUID();
      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      try {
        await dbPool.query(
          `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 't-target@m923.test', 'x')`,
          [transferTarget]
        );
        await dbPool.query(
          `INSERT INTO public.profiles (id, user_id, account_id, email, full_name, account_role) VALUES (gen_random_uuid(), $1, $2, 't-target@m923.test', 'Transfer Target', 'admin')`,
          [transferTarget, compA]
        );
        await dbPool.query(
          `INSERT INTO public.account_memberships (account_id, user_id, role, is_active) VALUES ($1, $2, 'admin', true)`,
          [compA, transferTarget]
        );

        // Concurrent mixed owner-removal: delete ownerA2 while demoting ownerA1 -> active owner count >= 1
        const c1 = new Pool({ connectionString: process.env.DATABASE_URL });
        const c2 = new Pool({ connectionString: process.env.DATABASE_URL });
        const runOp = async (pool: Pool, sql: string, params: unknown[]) => {
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            await client.query(`SELECT set_config('app.account_id', $1, true)`, [compA]);
            await client.query(`SELECT set_config('app.user_id', $1, true)`, [ownerA1]);
            await client.query(sql, params);
            await client.query('COMMIT');
            return 'ok';
          } catch {
            await client.query('ROLLBACK').catch(() => {});
            return 'blocked';
          } finally {
            client.release();
          }
        };

        const [r1, r2] = await Promise.all([
          runOp(
            c1,
            `UPDATE public.account_memberships SET role = 'admin' WHERE account_id = $1 AND user_id = $2`,
            [compA, ownerA1]
          ),
          runOp(
            c2,
            `DELETE FROM public.account_memberships WHERE account_id = $1 AND user_id = $2`,
            [compA, ownerA2]
          ),
        ]);
        await c1.end();
        await c2.end();

        const ownerCountRes = await dbPool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM public.account_memberships WHERE account_id = $1 AND role = 'owner' AND is_active = true`,
          [compA]
        );
        expect(Number(ownerCountRes.rows[0]?.cnt ?? 0)).toBeGreaterThanOrEqual(1);
        expect([r1, r2].includes('ok')).toBe(true);

        // Platform admin ownership transfer to transferTarget
        await transferCompanyOwnershipByAdmin({
          companyId: compA,
          newOwnerUserId: transferTarget,
          reason: 'M9.2.3 acceptance ownership transfer',
          admin: {
            adminId: superAdminId,
            email: 'sa@m923.test',
            fullName: 'Super Admin',
            role: 'super_admin',
            mfaEnabled: true,
            mfaVerified: true,
            sessionId: crypto.randomUUID(),
          },
        });

        const acctAfter = await dbPool.query<{ owner_user_id: string }>(
          `SELECT owner_user_id FROM public.accounts WHERE id = $1`,
          [compA]
        );
        expect(acctAfter.rows[0]?.owner_user_id).toBe(transferTarget);
      } finally {
        await dbPool.end();
      }
    });

    it('Task 6 & 7: verifies 6-role privilege boundaries, non-forced RLS table ownership, and pg_dump/pg_restore rehearsal', async () => {
      const roles = await superPool.query<{
        rolname: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
      }>(
        `SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
         FROM pg_roles
         WHERE rolname LIKE 'businzcalls_%'
         ORDER BY rolname`
      );
      expect(roles.rows.length).toBe(6);
      for (const r of roles.rows) {
        expect(r.rolsuper).toBe(false);
        expect(r.rolbypassrls).toBe(false);
        expect(r.rolcreatedb).toBe(false);
        expect(r.rolcreaterole).toBe(false);
      }

      // Confirm no cross-role memberships among businzcalls_* roles
      const mems = await superPool.query(
        `SELECT r.rolname AS role, m.rolname AS member
         FROM pg_auth_members am
         JOIN pg_roles r ON r.oid = am.roleid
         JOIN pg_roles m ON m.oid = am.member
         WHERE r.rolname LIKE 'businzcalls_%' AND m.rolname LIKE 'businzcalls_%'`
      );
      expect(mems.rows.length).toBe(0);

      // Audit RLS-enabled non-forced tables: confirm none are owned by runtime roles
      const dbPool = new Pool({ connectionString: suUrl(dbName) });
      const nonForced = await dbPool.query<{ relname: string; owner: string }>(
        `SELECT c.relname, r.rolname AS owner
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_roles r ON r.oid = c.relowner
         WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = true AND c.relforcerowsecurity = false
         ORDER BY c.relname`
      );
      const runtimeRoles = new Set([
        'businzcalls_app',
        'businzcalls_admin',
        'businzcalls_auth',
        'businzcalls_worker',
        'businzcalls_webhook',
      ]);
      for (const t of nonForced.rows) {
        expect(runtimeRoles.has(t.owner)).toBe(false);
      }

      // Backup & restore rehearsal via pg_dump / pg_restore
      const dumpFile = path.join(pgDir, 'm923.dump');
      const restoredDb = 'bc_m923_restored';
      const origPgPass = process.env.PGPASSWORD;
      process.env.PGPASSWORD = 'pg_su_pw';
      try {
        execFileSync('pg_dump', ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-Fc', '-f', dumpFile, dbName], {
          stdio: 'ignore',
        });
        await superPool.query(`CREATE DATABASE ${restoredDb} OWNER businzcalls_migrator;`);
        execFileSync(
          'pg_restore',
          ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', restoredDb, dumpFile],
          { stdio: 'ignore' }
        );
      } finally {
        process.env.PGPASSWORD = origPgPass;
      }

      const restoredPool = new Pool({ connectionString: suUrl(restoredDb) });
      const origMigs = await dbPool.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public._native_migrations`);
      const restMigs = await restoredPool.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public._native_migrations`);
      expect(restMigs.rows[0]?.cnt).toBe('35');
      expect(restMigs.rows[0]?.cnt).toBe(origMigs.rows[0]?.cnt);

      const origContacts = await dbPool.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.contacts`);
      const restContacts = await restoredPool.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.contacts`);
      expect(restContacts.rows[0]?.cnt).toBe(origContacts.rows[0]?.cnt);

      const svcOk = await serviceQuery<{ usr: string }>('admin', `SELECT current_user AS usr`);
      expect(svcOk.rows[0]?.usr).toBe('businzcalls_admin');

      await restoredPool.end();
      await dbPool.end();
    });
  }
);
