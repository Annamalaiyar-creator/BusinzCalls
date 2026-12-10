import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { runNativeMigrations } from './migrate';
import { closePool, query, withTenantTransaction } from './pool';
import { hashPassword } from '../auth/password';
import { createNativeSession, getActiveNativeSession, revokeNativeSession } from '../auth/session';
import { findActiveKeyByHash } from '../api-keys/store';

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
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 55433));
    });
    srv.on('error', reject);
  });
}

describe.skipIf(!hasLocalPostgres())('Native PostgreSQL Step B Integration', () => {
  let pgDir: string;
  let port: number;
  let adminUrl: string;
  let appUrl: string;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevSecret = process.env.AUTH_SESSION_SECRET;

  let accA: string;
  let accB: string;
  let userA: string;
  let userB: string;

  beforeAll(async () => {
    pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-pg-stepb-'));
    port = await getFreePort();
    execFileSync('initdb', ['-D', pgDir, '-U', 'postgres', '-A', 'trust'], {
      stdio: 'ignore',
    });
    execFileSync(
      'pg_ctl',
      ['-D', pgDir, '-l', path.join(pgDir, 'pg.log'), '-o', `-p ${port} -k ${pgDir} -h 127.0.0.1`, 'start'],
      { stdio: 'ignore' }
    );

    const basePool = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres`,
    });
    await basePool.query('CREATE DATABASE businzcalls;');
    await basePool.query(
      "CREATE ROLE businzcalls_migrator LOGIN PASSWORD 'mig_test_pw' NOSUPERUSER NOBYPASSRLS;"
    );
    await basePool.query(
      "CREATE ROLE businzcalls_app LOGIN PASSWORD 'app_test_pw' NOSUPERUSER NOBYPASSRLS;"
    );
    await basePool.query(
      "CREATE ROLE businzcalls_admin LOGIN PASSWORD 'adm_test_pw' NOSUPERUSER NOBYPASSRLS;"
    );
    await basePool.query(
      "CREATE ROLE businzcalls_auth LOGIN PASSWORD 'auth_test_pw' NOSUPERUSER NOBYPASSRLS;"
    );
    await basePool.query(
      "CREATE ROLE businzcalls_worker LOGIN PASSWORD 'wrk_test_pw' NOSUPERUSER NOBYPASSRLS;"
    );
    await basePool.query(
      "CREATE ROLE businzcalls_webhook LOGIN PASSWORD 'whk_test_pw' NOSUPERUSER NOBYPASSRLS;"
    );
    await basePool.query('GRANT ALL PRIVILEGES ON DATABASE businzcalls TO businzcalls_app;');
    await basePool.end();

    adminUrl = `postgresql://postgres@127.0.0.1:${port}/businzcalls`;
    appUrl = `postgresql://businzcalls_app:app_test_pw@127.0.0.1:${port}/businzcalls`;

    const res = await runNativeMigrations({ connectionString: adminUrl });
    expect(res.applied).toContain('0001_native_foundation.sql');
    expect(res.applied).toContain('0002_native_application_schema.sql');

    const migPool = new Pool({ connectionString: adminUrl });
    await migPool.query(
      'GRANT USAGE ON SCHEMA public TO businzcalls_app; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO businzcalls_app; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO businzcalls_app;'
    );
    await migPool.end();

    process.env.DATABASE_URL = appUrl;
    process.env.AUTH_SESSION_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    const hashA = await hashPassword('AlphaPass123!');
    const hashB = await hashPassword('BetaPass123!');
    const signupA = (
      await query<{ user_id: string; account_id: string }>(
        `SELECT * FROM public.create_workspace_signup($1, $2, 'Alpha Owner', 'Tenant Alpha')`,
        ['alpha@example.com', hashA]
      )
    ).rows[0];
    const signupB = (
      await query<{ user_id: string; account_id: string }>(
        `SELECT * FROM public.create_workspace_signup($1, $2, 'Beta Owner', 'Tenant Beta')`,
        ['beta@example.com', hashB]
      )
    ).rows[0];
    accA = signupA.account_id;
    accB = signupB.account_id;
    userA = signupA.user_id;
    userB = signupB.user_id;
  }, 30_000);

  afterAll(async () => {
    await closePool();
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevSecret === undefined) delete process.env.AUTH_SESSION_SECRET;
    else process.env.AUTH_SESSION_SECRET = prevSecret;

    if (pgDir) {
      try {
        execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], {
          stdio: 'ignore',
        });
      } catch {}
      fs.rmSync(pgDir, { recursive: true, force: true });
    }
  });

  it('enforces tenant RLS isolation across WhatsApp, AI, CRM, automation, and flow tables', async () => {
    const contactA = await withTenantTransaction({ accountId: accA, userId: userA }, async (client) => {
      const c = await client.query<{ id: string }>(
        "INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES ($1, $2, '+15550001111', 'Alice Contact') RETURNING id",
        [accA, userA]
      );
      await client.query(
        "INSERT INTO public.message_templates (account_id, user_id, name, body_text, status) VALUES ($1, $2, 'welcome_a', 'Hello {{1}}', 'APPROVED')",
        [accA, userA]
      );
      return c.rows[0].id;
    });

    await withTenantTransaction({ accountId: accB, userId: userB }, async (client) => {
      await client.query(
        "INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES ($1, $2, '+15550002222', 'Beta Contact')",
        [accB, userB]
      );
      await client.query(
        "INSERT INTO public.message_templates (account_id, user_id, name, body_text, status) VALUES ($1, $2, 'welcome_b', 'Hi {{1}}', 'PENDING')",
        [accB, userB]
      );
    });

    const seenByA = await withTenantTransaction({ accountId: accA, userId: userA }, async (client) => {
      const contacts = await client.query<{ id: string }>('SELECT id FROM public.contacts');
      const templates = await client.query<{ name: string }>('SELECT name FROM public.message_templates');
      return {
        contactIds: contacts.rows.map((r) => r.id),
        templateNames: templates.rows.map((r) => r.name),
      };
    });

    expect(seenByA.contactIds).toEqual([contactA]);
    expect(seenByA.templateNames).toEqual(['welcome_a']);
  });

  it('supports idempotent WhatsApp webhook message inserts and template updates', async () => {
    const result = await withTenantTransaction({ accountId: accA, userId: userA }, async (client) => {
      const contactRes = await client.query<{ id: string }>(
        "INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES ($1, $2, '+15551113333', 'Webhook Lead') RETURNING id",
        [accA, userA]
      );
      const convRes = await client.query<{ id: string }>(
        'INSERT INTO public.conversations (account_id, user_id, contact_id) VALUES ($1, $2, $3) RETURNING id',
        [accA, userA, contactRes.rows[0].id]
      );
      const convId = convRes.rows[0].id;

      const first = await client.query<{ id: string }>(
        `INSERT INTO public.messages (conversation_id, sender_type, content_type, content_text, message_id, status)
         VALUES ($1, 'customer', 'text', 'Hello!', 'wamid.idem-1', 'delivered')
         ON CONFLICT (message_id) WHERE message_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [convId]
      );
      const replay = await client.query<{ id: string }>(
        `INSERT INTO public.messages (conversation_id, sender_type, content_type, content_text, message_id, status)
         VALUES ($1, 'customer', 'text', 'Hello!', 'wamid.idem-1', 'delivered')
         ON CONFLICT (message_id) WHERE message_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [convId]
      );

      await client.query(
        "UPDATE public.message_templates SET status = 'REJECTED', rejection_reason = 'POLICY' WHERE account_id = $1 AND name = 'welcome_a'",
        [accA]
      );
      const tpl = await client.query<{ status: string; rejection_reason: string }>(
        "SELECT status, rejection_reason FROM public.message_templates WHERE account_id = $1 AND name = 'welcome_a'",
        [accA]
      );

      return { firstCount: first.rowCount, replayCount: replay.rowCount, tpl: tpl.rows[0] };
    });

    expect(result.firstCount).toBe(1);
    expect(result.replayCount).toBe(0);
    expect(result.tpl).toEqual({ status: 'REJECTED', rejection_reason: 'POLICY' });
  });

  it('supports AI config, knowledge chunks, native cosine_similarity, and FTS search', async () => {
    const searchRes = await withTenantTransaction({ accountId: accA, userId: userA }, async (client) => {
      await client.query(
        `INSERT INTO public.ai_configs (account_id, created_by, provider, model, api_key, is_active, auto_reply_enabled)
         VALUES ($1, $2, 'openai', 'gpt-4o-mini', 'enc-key', true, true)`,
        [accA, userA]
      );
      const docRes = await client.query<{ id: string }>(
        `INSERT INTO public.ai_knowledge_documents (account_id, created_by, title, content)
         VALUES ($1, $2, 'Pricing FAQ', 'Enterprise plan includes unlimited WhatsApp seats and CRM sync.')
         RETURNING id`,
        [accA, userA]
      );
      const docId = docRes.rows[0].id;
      await client.query(
        `INSERT INTO public.ai_knowledge_chunks (document_id, account_id, chunk_index, content, embedding)
         VALUES ($1, $2, 0, 'Enterprise plan includes unlimited WhatsApp seats and CRM sync.', ARRAY[1.0, 0.0, 0.0]::double precision[]),
                ($1, $2, 1, 'Starter plan includes one WhatsApp number.', ARRAY[0.0, 1.0, 0.0]::double precision[])`,
        [docId, accA]
      );

      const semantic = await client.query<{ content: string; score: number }>(
        `SELECT content, public.cosine_similarity(embedding, ARRAY[0.9, 0.1, 0.0]::double precision[]) AS score
         FROM public.ai_knowledge_chunks
         WHERE account_id = $1
         ORDER BY score DESC
         LIMIT 1`,
        [accA]
      );
      const fts = await client.query<{ content: string }>(
        `SELECT content FROM public.ai_knowledge_chunks
         WHERE account_id = $1 AND fts @@ plainto_tsquery('simple', 'unlimited CRM')`,
        [accA]
      );
      return { topSemantic: semantic.rows[0], ftsCount: fts.rowCount };
    });

    expect(searchRes.topSemantic.content).toContain('Enterprise plan');
    expect(searchRes.topSemantic.score).toBeGreaterThan(0.9);
    expect(searchRes.ftsCount).toBe(1);
  });

  it('supports CRM integrations, field mappings, automations, and flows with tenant isolation', async () => {
    const created = await withTenantTransaction({ accountId: accA, userId: userA }, async (client) => {
      const integ = await client.query<{ id: string }>(
        `INSERT INTO public.integrations (account_id, name, provider, base_url, auth_type, encrypted_credentials, status)
         VALUES ($1, 'HubSpot Prod', 'hubspot', 'https://api.hubapi.com', 'bearer', 'enc-cred', 'active')
         RETURNING id`,
        [accA]
      );
      await client.query(
        `INSERT INTO public.integration_field_mappings (integration_id, account_id, local_entity, local_field, remote_field, direction)
         VALUES ($1, $2, 'contact', 'email', 'properties.email', 'bidirectional')`,
        [integ.rows[0].id, accA]
      );

      const auto = await client.query<{ id: string }>(
        `INSERT INTO public.automations (account_id, user_id, name, trigger_type, is_active)
         VALUES ($1, $2, 'Welcome Auto', 'first_inbound_message', true)
         RETURNING id`,
        [accA, userA]
      );
      await client.query(
        `INSERT INTO public.automation_pending_executions (account_id, automation_id, user_id, next_step_position, status, run_at)
         VALUES ($1, $2, $3, 1, 'pending', now())`,
        [accA, auto.rows[0].id, userA]
      );

      const flow = await client.query<{ id: string }>(
        `INSERT INTO public.flows (account_id, user_id, name, status, trigger_type)
         VALUES ($1, $2, 'Lead Capture Flow', 'active', 'keyword')
         RETURNING id`,
        [accA, userA]
      );
      await client.query(
        `INSERT INTO public.flow_nodes (flow_id, node_key, node_type, config)
         VALUES ($1, 'start_1', 'start', '{}'::jsonb)`,
        [flow.rows[0].id]
      );
      return { integrationId: integ.rows[0].id, automationId: auto.rows[0].id, flowId: flow.rows[0].id };
    });

    expect(created.integrationId).toBeTruthy();

    const seenByB = await withTenantTransaction({ accountId: accB, userId: userB }, async (client) => {
      const integs = await client.query('SELECT id FROM public.integrations');
      const autos = await client.query('SELECT id FROM public.automations');
      const flows = await client.query('SELECT id FROM public.flows');
      return { integs: integs.rowCount, autos: autos.rowCount, flows: flows.rowCount };
    });

    expect(seenByB).toEqual({ integs: 0, autos: 0, flows: 0 });
  });

  it('enforces API key scopes, session revocation, transaction rollback, and concurrent writes', async () => {
    const rawKey = 'bc_live_test_secret_key_123456';
    const hashed = createHash('sha256').update(rawKey).digest('hex');
    await withTenantTransaction({ accountId: accA, userId: userA }, (c) =>
      c.query(
        `INSERT INTO public.api_keys (account_id, created_by, name, key_prefix, key_hash, scopes)
         VALUES ($1, $2, 'CI Key', 'bc_live_', $3, ARRAY['contacts:read', 'messages:write'])`,
        [accA, userA, hashed]
      )
    );

    const verified = await findActiveKeyByHash(hashed);
    expect(verified?.account_id).toBe(accA);
    expect(verified?.scopes).toEqual(['contacts:read', 'messages:write']);

    // Session revocation
    const sess = await createNativeSession({ userId: userA, accountId: accA });
    expect((await getActiveNativeSession(sess.cookieValue))?.userId).toBe(userA);
    expect(await revokeNativeSession(sess.sessionId, userA)).toBe(true);
    expect(await getActiveNativeSession(sess.cookieValue)).toBeNull();

    // Transaction rollback leaves zero trace
    await expect(
      withTenantTransaction({ accountId: accA, userId: userA }, async (client) => {
        await client.query(
          "INSERT INTO public.tags (account_id, user_id, name) VALUES ($1, $2, 'rollback-tag')",
          [accA, userA]
        );
        throw new Error('force rollback');
      })
    ).rejects.toThrow('force rollback');

    const tagAfterRollback = await withTenantTransaction({ accountId: accA, userId: userA }, async (client) => {
      return client.query("SELECT id FROM public.tags WHERE name = 'rollback-tag'");
    });
    expect(tagAfterRollback.rowCount).toBe(0);

    // Concurrent DB inserts
    await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        withTenantTransaction({ accountId: accA, userId: userA }, async (client) => {
          await client.query(
            'INSERT INTO public.tags (account_id, user_id, name) VALUES ($1, $2, $3)',
            [accA, userA, `concurrent-tag-${idx}`]
          );
        })
      )
    );
    const concurrentCount = await withTenantTransaction({ accountId: accA, userId: userA }, async (client) => {
      return client.query("SELECT id FROM public.tags WHERE name LIKE 'concurrent-tag-%'");
    });
    expect(concurrentCount.rowCount).toBe(5);
  });
});
