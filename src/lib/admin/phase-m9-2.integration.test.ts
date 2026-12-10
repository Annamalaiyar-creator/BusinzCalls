import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import {
  closePool,
  getServicePool,
  query,
  runWithTenantScope,
  serviceQuery,
  validatePoolIdentity,
  withTenantTransaction,
} from '@/lib/db/pool';
import { getAdminPoolSafe } from '@/lib/db/tenant-query';
import { runNativeMigrations } from '@/lib/db/migrate';
import {
  claimNextQueuedAiJob,
  reclaimExpiredAiQueueLeases,
  reconcileActualTokenUsage,
  tryReservePersistentQuota,
} from '@/lib/ai/request-manager';

import {
  createNativeSession,
  getActiveNativeSession,
  revokeNativeSession,
  createPasswordReset,
  consumePasswordReset,
} from '@/lib/auth/session';
import { findActiveKeyByHash } from '@/lib/api-keys/store';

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

function listMigrations(): string[] {
  const dir = path.join(process.cwd(), 'db', 'migrations');
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => path.join(dir, f));
}

describe.skipIf(!hasLocalPostgres())(
  'Phase M9.2 Multi-Tenant Database Security Hardening',
  () => {
    let pgDir = '';
    let port = 0;
    let superPool: Pool;
    let appPool: Pool;
    const origDbUrl = process.env.DATABASE_URL;
    const origAdminUrl = process.env.ADMIN_DATABASE_URL;
    const origAuthUrl = process.env.AUTH_DATABASE_URL;
    const origWorkerUrl = process.env.WORKER_DATABASE_URL;
    const origWebhookUrl = process.env.WEBHOOK_DATABASE_URL;
    const origAuthSecret = process.env.AUTH_SESSION_SECRET;
    const origEncKey = process.env.ENCRYPTION_KEY;
    const origRequireSeparateRoles = process.env.REQUIRE_SEPARATE_DB_ROLES;
    const origExpectedDb = process.env.EXPECTED_DATABASE_NAME;
    const suUrl = () => `postgresql://postgres:pg_su_pw@127.0.0.1:${port}/bc_m92_test`;

    const compA = crypto.randomUUID();
    const compB = crypto.randomUUID();
    const compC = crypto.randomUUID();
    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    const userMulti = crypto.randomUUID();
    const contactA = crypto.randomUUID();
    const contactB = crypto.randomUUID();
    const tagA = crypto.randomUUID();
    const tagB = crypto.randomUUID();
    const fieldA = crypto.randomUUID();
    const fieldB = crypto.randomUUID();
    const convA = crypto.randomUUID();
    const convB = crypto.randomUUID();
    const msgA = crypto.randomUUID();
    const msgB = crypto.randomUUID();
    const bcastA = crypto.randomUUID();
    const bcastB = crypto.randomUUID();
    const docA = crypto.randomUUID();
    const docB = crypto.randomUUID();
    const intA = crypto.randomUUID();
    const intB = crypto.randomUUID();
    const wcA = crypto.randomUUID();
    const wcB = crypto.randomUUID();

    beforeAll(async () => {
      await closePool().catch(() => {});
      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m92-pg-'));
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

      superPool = new Pool({
        connectionString: `postgresql://postgres:pg_su_pw@127.0.0.1:${port}/postgres`,
      });
      await superPool.query(
        `CREATE ROLE businzcalls_migrator LOGIN PASSWORD 'mig_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;`
      );
      await superPool.query(
        `CREATE ROLE businzcalls_app LOGIN PASSWORD 'app_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;`
      );
      await superPool.query(
        `CREATE ROLE businzcalls_admin LOGIN PASSWORD 'adm_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;`
      );
      await superPool.query(
        `CREATE ROLE businzcalls_auth LOGIN PASSWORD 'auth_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;`
      );
      await superPool.query(
        `CREATE ROLE businzcalls_worker LOGIN PASSWORD 'wrk_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;`
      );
      await superPool.query(
        `CREATE ROLE businzcalls_webhook LOGIN PASSWORD 'whk_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;`
      );
      await superPool.query(`CREATE DATABASE bc_m92_test OWNER businzcalls_migrator;`);

      const migPool = new Pool({
        connectionString: `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/bc_m92_test`,
      });
      const migrations = listMigrations();
      expect(migrations.length).toBeGreaterThanOrEqual(30);
      await migPool.query(`
        CREATE TABLE IF NOT EXISTS public._native_migrations (
          name TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
      `);
      for (const file of migrations) {
        await migPool.query(fs.readFileSync(file, 'utf8'));
      }
      await migPool.end();

      const adminDb = new Pool({
        connectionString: suUrl(),
      });
      await adminDb.query(`GRANT USAGE ON SCHEMA public TO businzcalls_app;`);
      await adminDb.query(`
        DO $$
        DECLARE
          tbl RECORD;
        BEGIN
          FOR tbl IN
            SELECT tablename
            FROM pg_tables
            WHERE schemaname = 'public'
              AND tablename NOT IN (
                '_native_migrations',
                'auth_rate_limits',
                'password_reset_tokens',
                'meta_data_deletion_requests',
                'users',
                'ai_provider_quota_windows',
                'ai_quota_reconciliations',
                'platform_admins',
                'platform_admin_sessions',
                'platform_audit_logs'
              )
          LOOP
            EXECUTE format(
              'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO businzcalls_app',
              tbl.tablename
            );
          END LOOP;
        END
        $$;
      `);
      await adminDb.query(
        `GRANT SELECT (id, email, created_at, updated_at) ON TABLE public.users TO businzcalls_app;`
      );
      await adminDb.query(
        `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO businzcalls_app;`
      );
      await adminDb.query(`
        GRANT EXECUTE ON FUNCTION
          public.current_account_id(),
          public.current_user_id(),
          public.is_trusted_platform_admin(),
          public.check_persistent_rate_limit(TEXT, INTEGER, INTEGER)
        TO businzcalls_app;
      `);

      // Seed synthetic Tenant A, Tenant B, Tenant C, and multi-company user
      await adminDb.query(
        `INSERT INTO public.users (id, email, password_hash)
         VALUES ($1, 'a@m92.local', 'hashA'), ($2, 'b@m92.local', 'hashB'), ($3, 'multi@m92.local', 'hashM')`,
        [userA, userB, userMulti]
      );
      await adminDb.query(
        `INSERT INTO public.accounts (id, name, owner_user_id, status, access_type)
         VALUES ($1, 'Tenant A Co', $4, 'active', 'paid'),
                ($2, 'Tenant B Co', $5, 'active', 'paid'),
                ($3, 'Tenant C Co', $5, 'active', 'free_trial')`,
        [compA, compB, compC, userA, userB]
      );
      await adminDb.query(
        `INSERT INTO public.profiles (user_id, account_id, account_role, full_name)
         VALUES ($1, $4, 'owner', 'Owner A'),
                ($2, $5, 'owner', 'Owner B'),
                ($3, $4, 'admin', 'Multi User')`,
        [userA, userB, userMulti, compA, compB]
      );
      await adminDb.query(
        `INSERT INTO public.account_memberships (user_id, account_id, role, is_active)
         VALUES ($1, $4, 'owner', true),
                ($2, $5, 'owner', true),
                ($3, $4, 'admin', true),
                ($3, $5, 'agent', true)`,
        [userA, userB, userMulti, compA, compB]
      );
      await adminDb.query(
        `INSERT INTO public.whatsapp_config (id, account_id, user_id, phone_number_id, access_token, verify_token, status)
         VALUES ($1, $3, $5, 'pn_a_92', 'enc_tok_a', 'vt_a', 'connected'),
                ($2, $4, $6, 'pn_b_92', 'enc_tok_b', 'vt_b', 'connected')`,
        [wcA, wcB, compA, compB, userA, userB]
      );
      await adminDb.query(
        `INSERT INTO public.contacts (id, account_id, user_id, phone, name)
         VALUES ($1, $3, $5, '+15550001001', 'Contact A'),
                ($2, $4, $6, '+15550002002', 'Contact B')`,
        [contactA, contactB, compA, compB, userA, userB]
      );
      await adminDb.query(
        `INSERT INTO public.tags (id, account_id, user_id, name, color)
         VALUES ($1, $3, $5, 'Tag A', '#111111'),
                ($2, $4, $6, 'Tag B', '#222222')`,
        [tagA, tagB, compA, compB, userA, userB]
      );
      await adminDb.query(
        `INSERT INTO public.custom_fields (id, account_id, user_id, field_name, field_type)
         VALUES ($1, $3, $5, 'Field A', 'text'),
                ($2, $4, $6, 'Field B', 'text')`,
        [fieldA, fieldB, compA, compB, userA, userB]
      );
      await adminDb.query(
        `INSERT INTO public.conversations (id, account_id, user_id, contact_id, whatsapp_config_id)
         VALUES ($1, $3, $5, $7, $9),
                ($2, $4, $6, $8, $10)`,
        [convA, convB, compA, compB, userA, userB, contactA, contactB, wcA, wcB]
      );
      await adminDb.query(
        `INSERT INTO public.messages (id, conversation_id, whatsapp_config_id, sender_type, content_type, content_text, message_id)
         VALUES ($1, $3, $5, 'customer', 'text', 'Hello A', 'wamid_a_92'),
                ($2, $4, $6, 'customer', 'text', 'Hello B', 'wamid_b_92')`,
        [msgA, msgB, convA, convB, wcA, wcB]
      );
      await adminDb.query(
        `INSERT INTO public.broadcasts (id, account_id, user_id, name, template_name, status)
         VALUES ($1, $3, $5, 'Bcast A', 'hello_world', 'draft'),
                ($2, $4, $6, 'Bcast B', 'hello_world', 'draft')`,
        [bcastA, bcastB, compA, compB, userA, userB]
      );
      await adminDb.query(
        `INSERT INTO public.ai_knowledge_documents (id, account_id, created_by, title, content)
         VALUES ($1, $3, $5, 'Doc A', 'Body A'),
                ($2, $4, $6, 'Doc B', 'Body B')`,
        [docA, docB, compA, compB, userA, userB]
      );
      await adminDb.query(
        `INSERT INTO public.integrations (id, account_id, created_by, name, provider, auth_type, status)
         VALUES ($1, $3, $5, 'CRM A', 'webhook', 'none', 'active'),
                ($2, $4, $6, 'CRM B', 'webhook', 'none', 'active')`,
        [intA, intB, compA, compB, userA, userB]
      );
      await adminDb.end();

      const appUrl = `postgresql://businzcalls_app:app_pw@127.0.0.1:${port}/bc_m92_test`;
      appPool = new Pool({ connectionString: appUrl });
      process.env.DATABASE_URL = appUrl;
      process.env.ADMIN_DATABASE_URL = `postgresql://businzcalls_admin:adm_pw@127.0.0.1:${port}/bc_m92_test`;
      process.env.AUTH_DATABASE_URL = `postgresql://businzcalls_auth:auth_pw@127.0.0.1:${port}/bc_m92_test`;
      process.env.WORKER_DATABASE_URL = `postgresql://businzcalls_worker:wrk_pw@127.0.0.1:${port}/bc_m92_test`;
      process.env.WEBHOOK_DATABASE_URL = `postgresql://businzcalls_webhook:whk_pw@127.0.0.1:${port}/bc_m92_test`;
      process.env.AUTH_SESSION_SECRET = 'm92_test_auth_session_secret_0123456789abcdef';
      process.env.ENCRYPTION_KEY =
        '1111111111111111111111111111111111111111111111111111111111111111';
      process.env.REQUIRE_SEPARATE_DB_ROLES = 'true';
      process.env.EXPECTED_DATABASE_NAME = 'bc_m92_test';
    }, 60_000);

    afterAll(async () => {
      await closePool().catch(() => {});
      if (origDbUrl !== undefined) process.env.DATABASE_URL = origDbUrl;
      else delete process.env.DATABASE_URL;
      if (origAdminUrl !== undefined) process.env.ADMIN_DATABASE_URL = origAdminUrl;
      else delete process.env.ADMIN_DATABASE_URL;
      if (origAuthUrl !== undefined) process.env.AUTH_DATABASE_URL = origAuthUrl;
      else delete process.env.AUTH_DATABASE_URL;
      if (origWorkerUrl !== undefined) process.env.WORKER_DATABASE_URL = origWorkerUrl;
      else delete process.env.WORKER_DATABASE_URL;
      if (origWebhookUrl !== undefined) process.env.WEBHOOK_DATABASE_URL = origWebhookUrl;
      else delete process.env.WEBHOOK_DATABASE_URL;
      if (origAuthSecret !== undefined) process.env.AUTH_SESSION_SECRET = origAuthSecret;
      else delete process.env.AUTH_SESSION_SECRET;
      if (origEncKey !== undefined) process.env.ENCRYPTION_KEY = origEncKey;
      else delete process.env.ENCRYPTION_KEY;
      if (origRequireSeparateRoles !== undefined) {
        process.env.REQUIRE_SEPARATE_DB_ROLES = origRequireSeparateRoles;
      } else {
        delete process.env.REQUIRE_SEPARATE_DB_ROLES;
      }
      if (origExpectedDb !== undefined) {
        process.env.EXPECTED_DATABASE_NAME = origExpectedDb;
      } else {
        delete process.env.EXPECTED_DATABASE_NAME;
      }
      await appPool?.end().catch(() => {});
      await superPool?.end().catch(() => {});
      if (pgDir && fs.existsSync(pgDir)) {
        try {
          execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], {
            stdio: 'ignore',
          });
        } catch {
          // Ignore if postgres failed to start
        }
        fs.rmSync(pgDir, { recursive: true, force: true });
      }
    });

    it('0030 removes all current_account_id() IS NULL bypasses and fixes peek_account_invitation search_path', async () => {
      const db = new Pool({
        connectionString: suUrl(),
      });
      try {
        const nullPols = await db.query<{ tablename: string; policyname: string }>(
          `SELECT tablename, policyname
           FROM pg_policies
           WHERE schemaname = 'public'
             AND (COALESCE(qual, '') ILIKE '%current_account_id() IS NULL%'
                  OR COALESCE(with_check, '') ILIKE '%current_account_id() IS NULL%'
                  OR COALESCE(qual, '') ILIKE '%current_user_id() IS NULL%'
                  OR COALESCE(with_check, '') ILIKE '%current_user_id() IS NULL%')`
        );
        expect(nullPols.rows).toEqual([]);

        const rlsOff = await db.query<{ relname: string }>(
          `SELECT c.relname
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity`
        );
        const offNames = rlsOff.rows.map((r) => r.relname).sort();
        expect(offNames).toEqual(['_native_migrations', 'auth_rate_limits']);

        const fnCfg = await db.query<{ proconfig: string[] | null }>(
          `SELECT proconfig FROM pg_proc WHERE proname = 'peek_account_invitation' LIMIT 1`
        );
        expect(fnCfg.rows[0]?.proconfig).toBeTruthy();
      } finally {
        await db.end();
      }
    });

    it('missing tenant context fails closed across tenant and core tables under businzcalls_app', async () => {
      const tables = [
        'accounts',
        'profiles',
        'contacts',
        'conversations',
        'messages',
        'tags',
        'whatsapp_config',
        'ai_configs',
        'ai_request_queue',
        'api_keys',
        'account_invitations',
        'user_sessions',
        'automations',
        'flows',
        'deals',
        'broadcasts',
        'integrations',
        'stored_files',
      ];
      for (const tbl of tables) {
        const res = await appPool.query(`SELECT COUNT(*)::int AS cnt FROM public.${tbl}`);
        expect(res.rows[0].cnt).toBe(0);
      }
      // users only exposes non-sensitive columns; password_hash and ai_provider_quota_windows are denied
      const userSafe = await appPool.query(`SELECT COUNT(*)::int AS cnt FROM public.users`);
      expect(userSafe.rows[0].cnt).toBe(0);
      await expect(
        appPool.query(`SELECT password_hash FROM public.users LIMIT 1`)
      ).rejects.toThrow(/permission denied/i);
      await expect(
        appPool.query(`SELECT * FROM public.ai_provider_quota_windows LIMIT 1`)
      ).rejects.toThrow(/permission denied/i);

      await expect(
        appPool.query(
          `INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES ($1, $2, '+15559990000', 'NoCtx')`,
          [compA, userA]
        )
      ).rejects.toThrow(/row-level security/i);

      await expect(
        appPool.query(`INSERT INTO public.accounts (name) VALUES ('Rogue Co')`)
      ).rejects.toThrow(/row-level security/i);
    });

    it('enforces Tenant A vs Tenant B isolation and protected account columns under businzcalls_app', async () => {
      await withTenantTransaction({ accountId: compA, userId: userA }, async (client) => {
        const accts = await client.query<{ id: string }>(`SELECT id FROM public.accounts`);
        expect(accts.rows.map((r) => r.id)).toEqual([compA]);

        const contacts = await client.query<{ id: string }>(`SELECT id FROM public.contacts`);
        expect(contacts.rows.map((r) => r.id)).toEqual([contactA]);

        const msgs = await client.query<{ id: string }>(`SELECT id FROM public.messages`);
        expect(msgs.rows.map((r) => r.id)).toEqual([msgA]);

        // Cross-tenant UPDATE/DELETE on B affects 0 rows
        const updB = await client.query(
          `UPDATE public.contacts SET name = 'Hijacked' WHERE id = $1`,
          [contactB]
        );
        expect(updB.rowCount).toBe(0);

        const delB = await client.query(`DELETE FROM public.contacts WHERE id = $1`, [contactB]);
        expect(delB.rowCount).toBe(0);

        // Cross-tenant INSERT into B fails RLS
      });

      await expect(
        withTenantTransaction({ accountId: compA, userId: userA }, (client) =>
          client.query(
            `INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES ($1, $2, '+15558880000', 'CrossIns')`,
            [compB, userA]
          )
        )
      ).rejects.toThrow(/row-level security/i);

      // Tenant A cannot modify protected billing/lifecycle columns on its own account
      await expect(
        withTenantTransaction({ accountId: compA, userId: userA }, (client) =>
          client.query(`UPDATE public.accounts SET access_type = 'complimentary' WHERE id = $1`, [
            compA,
          ])
        )
      ).rejects.toThrow(/Platform administrator privileges required/i);

      // Tenant A CAN update non-protected columns like name
      await withTenantTransaction({ accountId: compA, userId: userA }, async (client) => {
        const okUpd = await client.query(
          `UPDATE public.accounts SET name = 'Tenant A Updated' WHERE id = $1`,
          [compA]
        );
        expect(okUpd.rowCount).toBe(1);
      });

      // Multi-company user can see A and B, never C
      await withTenantTransaction({ accountId: compA, userId: userMulti }, async (client) => {
        const accts = await client.query<{ id: string }>(
          `SELECT id FROM public.accounts ORDER BY id`
        );
        const ids = accts.rows.map((r) => r.id).sort();
        expect(ids).toEqual([compA, compB].sort());
        expect(ids).not.toContain(compC);
      });
    });

    it('rejects all cross-tenant foreign key and junction relationships at DB level', async () => {
      // Cross-tenant contact_tags (contact A + tag B)
      await expect(
        withTenantTransaction({ accountId: compA, userId: userA }, (c) =>
          c.query(`INSERT INTO public.contact_tags (contact_id, tag_id) VALUES ($1, $2)`, [
            contactA,
            tagB,
          ])
        )
      ).rejects.toThrow();

      // Same-tenant contact_tags (contact A + tag A) succeeds
      await withTenantTransaction({ accountId: compA, userId: userA }, (c) =>
        c.query(
          `INSERT INTO public.contact_tags (contact_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [contactA, tagA]
        )
      );

      // Cross-tenant contact_custom_values (contact A + field B)
      await expect(
        withTenantTransaction({ accountId: compA, userId: userA }, (c) =>
          c.query(
            `INSERT INTO public.contact_custom_values (contact_id, custom_field_id, value) VALUES ($1, $2, 'x')`,
            [contactA, fieldB]
          )
        )
      ).rejects.toThrow();

      // Cross-tenant broadcast_recipients (broadcast A + contact B)
      await expect(
        withTenantTransaction({ accountId: compA, userId: userA }, (c) =>
          c.query(
            `INSERT INTO public.broadcast_recipients (broadcast_id, contact_id, status) VALUES ($1, $2, 'pending')`,
            [bcastA, contactB]
          )
        )
      ).rejects.toThrow();

      // Cross-conversation message_reactions (conv A + msg B)
      await expect(
        withTenantTransaction({ accountId: compA, userId: userA }, (c) =>
          c.query(
            `INSERT INTO public.message_reactions (conversation_id, message_id, emoji, actor_phone) VALUES ($1, $2, '👍', '+1555')`,
            [convA, msgB]
          )
        )
      ).rejects.toThrow();

      // Cross-tenant ai_knowledge_chunks (doc B + account A)
      await expect(
        withTenantTransaction({ accountId: compA, userId: userA }, (c) =>
          c.query(
            `INSERT INTO public.ai_knowledge_chunks (document_id, account_id, chunk_index, content) VALUES ($1, $2, 0, 'bad')`,
            [docB, compA]
          )
        )
      ).rejects.toThrow();

      // Cross-tenant integration_sync_logs (int B + account A)
      await expect(
        withTenantTransaction({ accountId: compA, userId: userA }, (c) =>
          c.query(
            `INSERT INTO public.integration_sync_logs (integration_id, account_id, direction, entity_type, status) VALUES ($1, $2, 'outbound', 'contact', 'ok')`,
            [intB, compA]
          )
        )
      ).rejects.toThrow();

      // Cross-tenant conversations (contact B + account A)
      await expect(
        withTenantTransaction({ accountId: compA, userId: userA }, (c) =>
          c.query(
            `INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id) VALUES ($1, $2, $3, $4)`,
            [compA, userA, contactB, wcA]
          )
        )
      ).rejects.toThrow();
    });

    it('auth, password reset, API keys, webhooks, and AI queue workers function via dedicated service roles while denied to businzcalls_app', async () => {
      // businzcalls_app is DENIED privileged cross-tenant SECURITY DEFINER functions & context spoofing
      await expect(
        appPool.query(`SELECT * FROM public.lookup_whatsapp_verify_tokens()`)
      ).rejects.toThrow(/permission denied/i);
      await expect(
        appPool.query(`SELECT * FROM public.lookup_user_for_login('a@m92.local')`)
      ).rejects.toThrow(/permission denied/i);
      await expect(
        appPool.query(`SELECT * FROM public.list_due_automation_executions(10)`)
      ).rejects.toThrow(/permission denied/i);
      await expect(
        withTenantTransaction({ accountId: compA, userId: userA }, async (c) => {
          await c.query(`SELECT set_config('app.platform_admin_context', '1', true)`);
          const r = await c.query(`SELECT id FROM public.accounts`);
          return r.rows;
        })
      ).resolves.toHaveLength(1); // Only compA, NOT compB or compC!

      // Non-admin employee (userMulti on compB where role='agent') cannot elevate role on profiles/memberships
      await expect(
        withTenantTransaction({ accountId: compB, userId: userMulti }, (c) =>
          c.query(
            `UPDATE public.account_memberships SET role = 'owner' WHERE user_id = $1 AND account_id = $2`,
            [userMulti, compB]
          )
        )
      ).rejects.toThrow(/Active administrator membership required/i);

      // Pipeline deletion cascades cleanly to deals (deals_pipeline_account_fk ON DELETE CASCADE)
      await withTenantTransaction({ accountId: compA, userId: userA }, async (c) => {
        const pRes = await c.query<{ id: string }>(
          `INSERT INTO public.pipelines (account_id, user_id, name) VALUES ($1, $2, 'Del Pipe') RETURNING id`,
          [compA, userA]
        );
        const pId = pRes.rows[0].id;
        const stRes = await c.query<{ id: string }>(
          `INSERT INTO public.pipeline_stages (pipeline_id, name, position) VALUES ($1, 'Lead', 0) RETURNING id`,
          [pId]
        );
        await c.query(
          `INSERT INTO public.deals (account_id, user_id, pipeline_id, stage_id, title) VALUES ($1, $2, $3, $4, 'Del Deal')`,
          [compA, userA, pId, stRes.rows[0].id]
        );
        await c.query(`DELETE FROM public.pipelines WHERE id = $1`, [pId]);
        const left = await c.query(`SELECT id FROM public.deals WHERE pipeline_id = $1`, [pId]);
        expect(left.rows).toHaveLength(0);
      });

      // Shared AI quota works via SECURITY DEFINER functions for businzcalls_worker
      const qRes = await serviceQuery<{ request_count: number }>(
        'worker',
        `SELECT request_count FROM public.reserve_ai_provider_quota('groq:m92', now(), 100)`
      );
      expect(qRes.rows[0]?.request_count).toBe(1);

      // Signup + login lookup + session lifecycle via AUTH_DATABASE_URL (businzcalls_auth)
      const authPool = new Pool({ connectionString: process.env.AUTH_DATABASE_URL });
      const signupRes = await authPool.query<{ user_id: string; account_id: string }>(
        `SELECT * FROM public.create_workspace_signup($1, $2, $3, $4)`,
        ['newco@m92.local', 'scrypt_hash_val', 'New Owner', 'New Co M92']
      );
      expect(signupRes.rows[0]?.user_id).toBeTruthy();

      const loginRes = await authPool.query<{ id: string; account_id: string }>(
        `SELECT id, account_id FROM public.lookup_user_for_login($1)`,
        ['newco@m92.local']
      );
      expect(loginRes.rows[0]?.id).toBe(signupRes.rows[0].user_id);
      await authPool.end();

      const sess = await createNativeSession({
        userId: signupRes.rows[0].user_id,
        accountId: signupRes.rows[0].account_id,
      });
      const active = await getActiveNativeSession(sess.cookieValue);
      expect(active?.userId).toBe(signupRes.rows[0].user_id);
      expect(active?.accountId).toBe(signupRes.rows[0].account_id);
      expect(await revokeNativeSession(sess.sessionId, signupRes.rows[0].user_id)).toBe(true);
      expect(await getActiveNativeSession(sess.cookieValue)).toBeNull();

      // Password reset
      const rst = await createPasswordReset('newco@m92.local');
      expect(rst?.rawToken).toBeTruthy();
      expect(await consumePasswordReset(rst!.rawToken, 'next_hash_123456')).toBe(true);

      // API key lookup
      const rawKeyHash = crypto.createHash('sha256').update('callz_live_m92').digest('hex');
      await withTenantTransaction({ accountId: compA, userId: userA }, (c) =>
        c.query(
          `INSERT INTO public.api_keys (account_id, created_by, name, key_prefix, key_hash, scopes)
           VALUES ($1, $2, 'M92 Key', 'callz_live', $3, ARRAY['contacts:read'])`,
          [compA, userA, rawKeyHash]
        )
      );
      const foundKey = await findActiveKeyByHash(rawKeyHash);
      expect(foundKey?.account_id).toBe(compA);

      // Webhook helpers via WEBHOOK_DATABASE_URL (businzcalls_webhook)
      const webhookPool = new Pool({ connectionString: process.env.WEBHOOK_DATABASE_URL });
      const tokens = await webhookPool.query<{ id: string }>(
        `SELECT id FROM public.lookup_whatsapp_verify_tokens()`
      );
      expect(tokens.rows.length).toBeGreaterThanOrEqual(2);
      const resolvedAcct = await webhookPool.query<{ account_id: string }>(
        `SELECT account_id FROM public.resolve_account_for_phone_number('pn_a_92')`
      );
      expect(resolvedAcct.rows[0]?.account_id).toBe(compA);
      await webhookPool.end();

      // AI queue worker helpers via WORKER_DATABASE_URL (businzcalls_worker)
      await withTenantTransaction({ accountId: compA, userId: userA }, (c) =>
        c.query(
          `INSERT INTO public.ai_request_queue (account_id, provider, org_quota_key, status)
           VALUES ($1, 'groq', 'groq:test', 'queued')`,
          [compA]
        )
      );
      const job = await claimNextQueuedAiJob('worker-m92');
      expect(job?.account_id).toBe(compA);
      expect(await reclaimExpiredAiQueueLeases()).toBe(0);
    });

    it('connection pool never leaks tenant context across concurrent requests or rollbacks', async () => {
      const results = await Promise.all([
        withTenantTransaction({ accountId: compA, userId: userA }, async (c) => {
          const r = await c.query<{ id: string }>(`SELECT id FROM public.contacts`);
          return r.rows.map((x) => x.id);
        }),
        withTenantTransaction({ accountId: compB, userId: userB }, async (c) => {
          const r = await c.query<{ id: string }>(`SELECT id FROM public.contacts`);
          return r.rows.map((x) => x.id);
        }),
        runWithTenantScope({ accountId: compA, userId: userA }, async () => {
          const r = await query<{ id: string }>(`SELECT id FROM public.contacts`);
          return r.rows.map((x) => x.id);
        }),
        withTenantTransaction({ accountId: compA, userId: userA }, async () => {
          throw new Error('forced rollback');
        }).catch(() => 'rolled_back'),
      ]);

      expect(results[0]).toEqual([contactA]);
      expect(results[1]).toEqual([contactB]);
      expect(results[2]).toEqual([contactA]);
      expect(results[3]).toBe('rolled_back');

      // After all concurrent/rolled-back transactions, bare pool query has NO tenant context
      const after = await query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.contacts`
      );
      expect(after.rows[0].cnt).toBe(0);
    });

    it('0032 eliminates all bare app.platform_admin_context and duplicate policies and blocks spoofing across populated tables', async () => {
      const su = new Pool({ connectionString: suUrl() });
      try {
        const barePolicies = await su.query<{ tablename: string; policyname: string }>(
          `SELECT tablename, policyname
           FROM pg_policies
           WHERE schemaname = 'public'
             AND (
               COALESCE(qual, '') ILIKE '%platform_admin_context%'
               OR COALESCE(with_check, '') ILIKE '%platform_admin_context%'
               OR policyname = 'platform_admin_context_isolation'
             )`
        );
        expect(barePolicies.rows).toEqual([]);

        // Verify password_reset_tokens policy requires trusted auth/migrator role
        const prtPol = await su.query<{ qual: string }>(
          `SELECT qual FROM pg_policies WHERE schemaname = 'public' AND tablename = 'password_reset_tokens' AND policyname = 'password_reset_tokens_isolation'`
        );
        expect(prtPol.rows[0]?.qual).toContain('businzcalls_auth');

        // Seed a platform_admins row and a password_reset_tokens row as superuser
        const paId = crypto.randomUUID();
        await su.query(
          `INSERT INTO public.platform_admins (id, email, full_name, password_hash, is_active)
           VALUES ($1, 'sa@m92.local', 'SA', 'hash', true)`,
          [paId]
        );
        const prtId = crypto.randomUUID();
        await su.query(
          `INSERT INTO public.password_reset_tokens (id, user_id, token_hash, expires_at)
           VALUES ($1, $2, 'prt_hash_m92', now() + interval '1 hour')`,
          [prtId, userA]
        );
      } finally {
        await su.end();
      }

      // Spoofing app.platform_admin_context = '1' & app.password_reset_fn = '1' as businzcalls_app must fail closed
      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `SELECT set_config('app.platform_admin_context', '1', true), set_config('app.password_reset_fn', '1', true)`
        );
        const msgs = await client.query(`SELECT id FROM public.messages`);
        expect(msgs.rows).toEqual([]);
        const memberships = await client.query(`SELECT id FROM public.account_memberships`);
        expect(memberships.rows).toEqual([]);
        await expect(
          client.query(`SELECT id FROM public.platform_admins`)
        ).rejects.toMatchObject({ code: '42501' });
        await client.query('ROLLBACK');

        await client.query('BEGIN');
        await client.query(
          `SELECT set_config('app.platform_admin_context', '1', true), set_config('app.password_reset_fn', '1', true)`
        );
        await expect(
          client.query(`SELECT id FROM public.password_reset_tokens`)
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    });

    it('enforces profile INSERT/DELETE, cross-company admin inheritance prevention, and last-owner guard', async () => {
      const attackerId = crypto.randomUUID();
      const su = new Pool({ connectionString: suUrl() });
      try {
        await su.query(
          `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'inherit@m92.local', 'h')`,
          [attackerId]
        );
        // Attacker is OWNER in Company A (profiles), but only EMPLOYEE in Company B (or no membership in C)
        await su.query(
          `INSERT INTO public.profiles (id, user_id, account_id, email, full_name, account_role)
           VALUES (gen_random_uuid(), $1, $2, 'inherit@m92.local', 'Attacker', 'owner')`,
          [attackerId, compA]
        );
        await su.query(
          `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
           VALUES ($1, $2, 'owner', true), ($3, $2, 'employee', true)`,
          [compA, attackerId, compB]
        );
      } finally {
        await su.end();
      }

      // Cross-company inheritance: attacker scoped to Company B or C must NOT inherit owner role from Company A profile
      await expect(
        withTenantTransaction({ accountId: compB, userId: attackerId }, (c) =>
          c.query(
            `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
             VALUES ($1, $2, 'admin', true)`,
            [compB, userB]
          )
        )
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        withTenantTransaction({ accountId: compC, userId: attackerId }, (c) =>
          c.query(
            `INSERT INTO public.profiles (id, user_id, account_id, email, full_name, account_role)
             VALUES (gen_random_uuid(), $1, $2, 'inherit@m92.local', 'Attacker', 'owner')`,
            [attackerId, compC]
          )
        )
      ).rejects.toMatchObject({ code: '42501' });

      // Unauthorized profile DELETE by employee fails with 42501
      await expect(
        withTenantTransaction({ accountId: compB, userId: attackerId }, (c) =>
          c.query(`DELETE FROM public.profiles WHERE account_id = $1 AND user_id = $2`, [compB, userB])
        )
      ).rejects.toMatchObject({ code: '42501' });

      // Last-owner guard: Owner B cannot delete or demote themselves when they are the sole active owner of Company B
      await expect(
        withTenantTransaction({ accountId: compB, userId: userB }, (c) =>
          c.query(`DELETE FROM public.account_memberships WHERE account_id = $1 AND user_id = $2`, [compB, userB])
        )
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        withTenantTransaction({ accountId: compB, userId: userB }, (c) =>
          c.query(
            `UPDATE public.account_memberships SET role = 'admin' WHERE account_id = $1 AND user_id = $2`,
            [compB, userB]
          )
        )
      ).rejects.toMatchObject({ code: '42501' });
    });

    it('enforces strict pool separation and identity validation under REQUIRE_SEPARATE_DB_ROLES=true', async () => {
      // Missing ADMIN_DATABASE_URL must throw (no fallback to app pool)
      const savedAdmin = process.env.ADMIN_DATABASE_URL;
      await closePool();
      delete process.env.ADMIN_DATABASE_URL;
      expect(() => getAdminPoolSafe()).toThrow(/ADMIN_DATABASE_URL is required/);

      // Wrong role in ADMIN_DATABASE_URL (businzcalls_app) must fail validatePoolIdentity
      process.env.ADMIN_DATABASE_URL = process.env.DATABASE_URL;
      const wrongRolePool = getServicePool('admin');
      await expect(validatePoolIdentity('admin', wrongRolePool)).rejects.toThrow(
        /Strict DB role mismatch/
      );

      // Superuser runtime credential must be rejected
      const suRuntimePool = new Pool({ connectionString: suUrl() });
      await expect(validatePoolIdentity('app', suRuntimePool)).rejects.toThrow(
        /must not have SUPERUSER or BYPASSRLS/
      );
      await suRuntimePool.end();

      // Wrong EXPECTED_DATABASE_NAME must be rejected
      process.env.ADMIN_DATABASE_URL = savedAdmin;
      await closePool();
      process.env.EXPECTED_DATABASE_NAME = 'wrong_db_name';
      await expect(
        serviceQuery('admin', 'SELECT 1')
      ).rejects.toThrow(/does not match expected database/);

      // Restore valid config
      process.env.EXPECTED_DATABASE_NAME = 'bc_m92_test';
      await closePool();
      const ok = await serviceQuery<{ usr: string }>('admin', 'SELECT current_user AS usr');
      expect(ok.rows[0]?.usr).toBe('businzcalls_admin');
    });

    it('locks AI quota functions & legacy invitation peek to trusted service roles with idempotent reconciliation', async () => {
      // businzcalls_app cannot execute reserve_ai_provider_quota, reconcile_ai_provider_quota, or peek_account_invitation
      await expect(
        appPool.query(
          `SELECT * FROM public.reserve_ai_provider_quota('groq:test', now(), 100)`
        )
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        appPool.query(
          `SELECT public.reconcile_ai_provider_quota('groq:test', now(), 50, 'idem-app-1', gen_random_uuid(), NULL)`
        )
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        appPool.query(`SELECT * FROM public.peek_account_invitation('nonexistent')`)
      ).rejects.toMatchObject({ code: '42501' });

      // businzcalls_worker succeeds via request-manager helpers & prevents duplicate reconciliation
      const quotaRes = await tryReservePersistentQuota({
        accountId: compA,
        orgQuotaKey: 'groq:closure-test',
        estimatedTokens: 500,
        maxOrgRpm: 100,
        maxOrgTpm: 100_000,
        maxWorkspaceRpm: 100,
      });
      expect(quotaRes.allowed).toBe(true);

      const idemKey = `idem-${crypto.randomUUID()}`;
      await reconcileActualTokenUsage({
        orgQuotaKey: 'groq:closure-test',
        estimatedTokens: 500,
        actualTokens: 320,
        idempotencyKey: idemKey,
        reservationId: quotaRes.reservationId,
        windowMinute: quotaRes.windowMinute,
      });
      // Second reconciliation with same idempotencyKey must not double-count actual_tokens
      await reconcileActualTokenUsage({
        orgQuotaKey: 'groq:closure-test',
        estimatedTokens: 500,
        actualTokens: 320,
        idempotencyKey: idemKey,
        reservationId: quotaRes.reservationId,
        windowMinute: quotaRes.windowMinute,
      });

      const windowMinute = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
      const workerCheck = await serviceQuery<{ actual_tokens: number }>(
        'worker',
        `SELECT actual_tokens FROM public.ai_provider_quota_windows WHERE quota_key = $1 AND window_minute = $2`,
        ['groq:closure-test', windowMinute]
      );
      expect(workerCheck.rows[0]?.actual_tokens).toBe(320);

      // Out-of-bounds tokens must fail with SQLSTATE 22023
      await expect(
        serviceQuery(
          'worker',
          `SELECT * FROM public.reserve_ai_provider_quota('groq:closure-test', now(), 99999999)`
        )
      ).rejects.toMatchObject({ code: '22023' });
    });

    it('serializes concurrent runNativeMigrations and fails immediately if lock-holding connection drops', async () => {
      const migDbUrl = `postgresql://businzcalls_migrator:mig_pw@127.0.0.1:${port}/bc_m92_test`;
      const tmpMigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m92-mig-'));
      fs.writeFileSync(
        path.join(tmpMigDir, '9999_lock_test.sql'),
        'SELECT pg_sleep(0.15);'
      );

      try {
        // Two simultaneous runNativeMigrations invocations must serialize cleanly
        const [r1, r2] = await Promise.all([
          runNativeMigrations({
            connectionString: migDbUrl,
            migrationsDir: tmpMigDir,
            expectedDatabase: 'bc_m92_test',
            expectedUser: 'businzcalls_migrator',
            lockTimeoutMs: 5000,
          }),
          runNativeMigrations({
            connectionString: migDbUrl,
            migrationsDir: tmpMigDir,
            expectedDatabase: 'bc_m92_test',
            expectedUser: 'businzcalls_migrator',
            lockTimeoutMs: 5000,
          }),
        ]);
        const totalApplied = r1.applied.length + r2.applied.length;
        expect(totalApplied).toBe(1);

        // Lock timeout when another session holds the advisory lock
        const blocker = new Pool({ connectionString: migDbUrl });
        const blockerClient = await blocker.connect();
        await blockerClient.query('SELECT pg_advisory_lock(728391045)');
        try {
          await expect(
            runNativeMigrations({
              connectionString: migDbUrl,
              migrationsDir: tmpMigDir,
              expectedDatabase: 'bc_m92_test',
              lockTimeoutMs: 250,
            })
          ).rejects.toThrow(/Timed out after 250ms waiting for migration advisory lock/);
        } finally {
          await blockerClient.query('SELECT pg_advisory_unlock(728391045)').catch(() => {});
          blockerClient.release();
          await blocker.end();
        }

        // Connection interruption during migration fails immediately (does not continue on replacement connection)
        fs.writeFileSync(
          path.join(tmpMigDir, '9999_kill_test.sql'),
          'SELECT pg_terminate_backend(pg_backend_pid());'
        );
        await expect(
          runNativeMigrations({
            connectionString: migDbUrl,
            migrationsDir: tmpMigDir,
            expectedDatabase: 'bc_m92_test',
            reapplyAll: true,
          })
        ).rejects.toThrow();
      } finally {
        fs.rmSync(tmpMigDir, { recursive: true, force: true });
      }
    });
  }
);
