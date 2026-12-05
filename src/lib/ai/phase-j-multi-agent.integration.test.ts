import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';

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
      srv.close(() =>
        resolve(typeof addr === 'object' && addr ? addr.port : 55442)
      );
    });
    srv.on('error', reject);
  });
}

const mockAuth = {
  accountId: '',
  userId: '',
  role: 'owner' as 'owner' | 'admin' | 'agent',
};

vi.mock('@/lib/auth/account', () => ({
  requireRole: vi.fn(async (minRole: string) => {
    if (minRole === 'admin' && mockAuth.role === 'agent') {
      throw new Error('FORBIDDEN');
    }
    if (minRole === 'owner' && mockAuth.role !== 'owner') {
      throw new Error('FORBIDDEN');
    }
    return {
      accountId: mockAuth.accountId,
      userId: mockAuth.userId,
      role: mockAuth.role,
    };
  }),
  toErrorResponse: vi.fn((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    const status = msg === 'FORBIDDEN' ? 403 : 500;
    return new Response(JSON.stringify({ error: msg }), { status });
  }),
}));

vi.mock('@/lib/auth/csrf', () => ({
  verifyCsrfOrigin: vi.fn(() => true),
}));

describe.skipIf(!hasLocalPostgres())(
  'Phase J Multi-Agent AI Management & Routing (PostgreSQL 0012)',
  () => {
    let pgDir: string;
    let port: number;
    let dbUrl: string;
    let appDbUrl: string;
    let pool: Pool;

    let accountA: string;
    let accountB: string;
    let ownerA: string;
    let employeeA: string;
    let ownerB: string;
    let waA1: string;
    let waA2: string;
    let contactA: string;

    const origDatabaseUrl = process.env.DATABASE_URL;
    const origEncKey = process.env.WHATSAPP_ENCRYPTION_KEY;

    beforeAll(async () => {
      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-phasej-pg-'));
      port = await getFreePort();
      execFileSync('initdb', ['-D', pgDir, '-U', 'postgres', '-A', 'trust'], {
        stdio: 'ignore',
      });
      execFileSync(
        'pg_ctl',
        [
          '-D',
          pgDir,
          '-l',
          path.join(pgDir, 'pg.log'),
          '-o',
          `-p ${port} -k ${pgDir} -h 127.0.0.1`,
          'start',
        ],
        { stdio: 'ignore' }
      );

      const base = `postgresql://postgres@127.0.0.1:${port}`;
      const rootPool = new Pool({ connectionString: `${base}/postgres` });
      await rootPool.query(
        "CREATE ROLE businzcalls_app LOGIN PASSWORD 'pw' NOSUPERUSER NOBYPASSRLS;"
      );
      await rootPool.query('CREATE DATABASE businzcalls;');
      await rootPool.end();

      dbUrl = `${base}/businzcalls`;
      appDbUrl = `postgresql://businzcalls_app:pw@127.0.0.1:${port}/businzcalls`;

      for (const f of [
        '0001_native_foundation.sql',
        '0002_native_application_schema.sql',
        '0003_native_realtime_notify.sql',
        '0004_native_realtime_durable.sql',
        '0005_controlled_ai_autoreplies.sql',
        '0006_multi_whatsapp_accounts.sql',
        '0007_ai_reply_logs_backfill.sql',
        '0008_message_connection_backfill.sql',
        '0009_secure_invitation_redemption.sql',
        '0010_whatsapp_embedded_signup_coexistence.sql',
        '0011_universal_messaging_providers.sql',
      ]) {
        execFileSync(
          'psql',
          [
            dbUrl,
            '-v',
            'ON_ERROR_STOP=1',
            '-f',
            path.join(process.cwd(), 'db/migrations', f),
          ],
          { stdio: 'ignore' }
        );
      }

      pool = new Pool({ connectionString: dbUrl });
      await pool.query(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO businzcalls_app;'
      );
      await pool.query(
        'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO businzcalls_app;'
      );

      const accA = await pool.query<{ id: string }>(
        "INSERT INTO public.accounts (name) VALUES ('Workspace A') RETURNING id"
      );
      accountA = accA.rows[0].id;
      const accB = await pool.query<{ id: string }>(
        "INSERT INTO public.accounts (name) VALUES ('Workspace B') RETURNING id"
      );
      accountB = accB.rows[0].id;

      const u1 = await pool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('owner@a.local', 'scrypt$a$b') RETURNING id"
      );
      ownerA = u1.rows[0].id;
      const u2 = await pool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('emp@a.local', 'scrypt$a$b') RETURNING id"
      );
      employeeA = u2.rows[0].id;
      const u3 = await pool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('owner@b.local', 'scrypt$a$b') RETURNING id"
      );
      ownerB = u3.rows[0].id;

      await pool.query(
        `INSERT INTO public.profiles (user_id, account_id, account_role, full_name)
         VALUES ($1, $4, 'owner', 'Owner A'),
                ($2, $4, 'agent', 'Employee A'),
                ($3, $5, 'owner', 'Owner B')`,
        [ownerA, employeeA, ownerB, accountA, accountB]
      );

      process.env.WHATSAPP_ENCRYPTION_KEY =
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const { encrypt } = await import('@/lib/whatsapp/encryption');
      const encWa = encrypt('EAA_test');
      const encAi = encrypt('sk-legacy-disabled');

      const w1 = await pool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (account_id, user_id, phone_number_id, access_token, status, is_default, is_active)
         VALUES ($1, $2, 'pn_a1', $3, 'connected', true, true) RETURNING id`,
        [accountA, ownerA, encWa]
      );
      waA1 = w1.rows[0].id;
      const w2 = await pool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (account_id, user_id, phone_number_id, access_token, status, is_default, is_active)
         VALUES ($1, $2, 'pn_a2', $3, 'connected', false, true) RETURNING id`,
        [accountA, ownerA, encWa]
      );
      waA2 = w2.rows[0].id;

      const con = await pool.query<{ id: string }>(
        `INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES ($1, $2, '+919999900000', 'Lead') RETURNING id`,
        [accountA, ownerA]
      );
      contactA = con.rows[0].id;

      // Seed a legacy disabled ai_config to ensure 0012 preserves disabled state
      await pool.query(
        `INSERT INTO public.ai_configs (account_id, created_by, provider, model, api_key, is_active, reply_mode)
         VALUES ($1, $2, 'openai', 'gpt-5.4-mini', $3, false, 'disabled')`,
        [accountA, ownerA, encAi]
      );

      // Apply 0012 twice for idempotency
      for (let i = 0; i < 2; i++) {
        execFileSync(
          'psql',
          [
            dbUrl,
            '-v',
            'ON_ERROR_STOP=1',
            '-f',
            path.join(process.cwd(), 'db/migrations/0012_multi_agent_ai_management.sql'),
          ],
          { stdio: 'ignore' }
        );
      }

      process.env.DATABASE_URL = appDbUrl;
      const { closePool } = await import('@/lib/db/pool');
      await closePool();
    }, 60_000);

    afterAll(async () => {
      const { closePool } = await import('@/lib/db/pool');
      await closePool().catch(() => {});
      await pool?.end().catch(() => {});
      if (pgDir) {
        try {
          execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], {
            stdio: 'ignore',
          });
        } catch {}
        fs.rmSync(pgDir, { recursive: true, force: true });
      }
      process.env.DATABASE_URL = origDatabaseUrl;
      process.env.WHATSAPP_ENCRYPTION_KEY = origEncKey;
    });

    beforeEach(() => {
      mockAuth.accountId = accountA;
      mockAuth.userId = ownerA;
      mockAuth.role = 'owner';
    });

    it('preserves legacy disabled ai_config without enabling automation', async () => {
      const { rows } = await pool.query<{
        is_active: boolean;
        reply_mode: string;
        is_default: boolean;
      }>(
        `SELECT is_active, reply_mode, is_default FROM public.ai_agents WHERE account_id = $1`,
        [accountA]
      );
      expect(rows[0]).toEqual({
        is_active: false,
        reply_mode: 'disabled',
        is_default: true,
      });
    });

    it('enforces deterministic routing priority, disabled-agent non-fallback, and tenant/knowledge isolation', async () => {
      const {
        createAiAgent,
        resolveAiAgentForInbound,
        setAgentAssignment,
        archiveAiAgent,
      } = await import('@/lib/ai/agents');
      const { retrieveKnowledge } = await import('@/lib/ai/knowledge');

      // Create 3 active agents in Workspace A + 1 in Workspace B
      const defaultAgent = await createAiAgent({
        accountId: accountA,
        userId: ownerA,
        name: 'Default Agent',
        provider: 'openai',
        model: 'gpt-5.4-mini',
        apiKey: 'sk-def',
        replyMode: 'live',
        isActive: true,
        isDefault: true,
      });
      const connAgent = await createAiAgent({
        accountId: accountA,
        userId: ownerA,
        name: 'Number 2 Agent',
        provider: 'anthropic',
        model: 'claude-haiku-4-5-20251001',
        apiKey: 'sk-ant-1',
        replyMode: 'live',
        isActive: true,
      });
      const empAgent = await createAiAgent({
        accountId: accountA,
        userId: ownerA,
        name: 'Employee Agent',
        provider: 'openai_compatible',
        baseUrl: 'https://api.groq.com/openai/v1',
        model: 'llama-3.3-70b-versatile',
        apiKey: 'gsk_123',
        replyMode: 'live',
        isActive: true,
      });
      const convAgent = await createAiAgent({
        accountId: accountA,
        userId: ownerA,
        name: 'Conv Specific Agent',
        provider: 'openai',
        model: 'gpt-5.4-mini',
        apiKey: 'sk-conv',
        replyMode: 'disabled', // explicitly disabled at conversation level
        isActive: true,
      });

      const wsB_Agent = await createAiAgent({
        accountId: accountB,
        userId: ownerB,
        name: 'Workspace B Agent',
        provider: 'openai',
        model: 'gpt-5.4-mini',
        apiKey: 'sk-ws-b',
        replyMode: 'live',
        isActive: true,
        isDefault: true,
      });

      await setAgentAssignment({
        accountId: accountA,
        userId: ownerA,
        agentId: connAgent.id,
        scopeType: 'whatsapp_config',
        scopeId: waA2,
      });
      await setAgentAssignment({
        accountId: accountA,
        userId: ownerA,
        agentId: empAgent.id,
        scopeType: 'employee',
        scopeId: employeeA,
      });

      // Cross-workspace assignment must fail
      await expect(
        setAgentAssignment({
          accountId: accountA,
          userId: ownerA,
          agentId: wsB_Agent.id,
          scopeType: 'workspace',
          scopeId: 'default',
        })
      ).rejects.toThrow(/not found/);

      const { rows: convs } = await pool.query<{ id: string }>(
        `INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [accountA, ownerA, contactA, waA1]
      );
      const convId = convs[0].id;

      // 1. Default fallback on waA1
      const rDefault = await resolveAiAgentForInbound({
        accountId: accountA,
        conversationId: convId,
        whatsappConfigId: waA1,
      });
      expect(rDefault?.agent.id).toBe(defaultAgent.id);
      expect(rDefault?.routingReason).toBe('workspace_default');

      // 2. Connection assignment beats default on waA2
      const rConn = await resolveAiAgentForInbound({
        accountId: accountA,
        conversationId: convId,
        whatsappConfigId: waA2,
      });
      expect(rConn?.agent.id).toBe(connAgent.id);
      expect(rConn?.routingReason).toBe('connection_assignment');

      // 3. Employee assignment beats connection assignment
      const rEmp = await resolveAiAgentForInbound({
        accountId: accountA,
        conversationId: convId,
        whatsappConfigId: waA2,
        assignedEmployeeId: employeeA,
      });
      expect(rEmp?.agent.id).toBe(empAgent.id);
      expect(rEmp?.routingReason).toBe('employee_assignment');

      // 4. Explicit disabled conversation agent never falls back
      await pool.query(
        `UPDATE public.conversations SET ai_agent_id = $1 WHERE id = $2`,
        [convAgent.id, convId]
      );
      const rConvDisabled = await resolveAiAgentForInbound({
        accountId: accountA,
        conversationId: convId,
        whatsappConfigId: waA2,
        assignedEmployeeId: employeeA,
      });
      expect(rConvDisabled).toBeNull();

      // 5. Knowledge base agent-specific isolation
      const docPrivate = await pool.query<{ id: string }>(
        `INSERT INTO public.ai_knowledge_documents (account_id, title, content, is_shared, is_approved)
         VALUES ($1, 'VIP Pricing', 'VIP price is 500 INR', false, true) RETURNING id`,
        [accountA]
      );
      await pool.query(
        `INSERT INTO public.ai_knowledge_chunks (document_id, account_id, chunk_index, content)
         VALUES ($1, $2, 0, 'VIP price is 500 INR')`,
        [docPrivate.rows[0].id, accountA]
      );
      await pool.query(
        `INSERT INTO public.ai_agent_knowledge_links (account_id, agent_id, document_id)
         VALUES ($1, $2, $3)`,
        [accountA, empAgent.id, docPrivate.rows[0].id]
      );

      const empKnowledge = await retrieveKnowledge(
        accountA,
        { embeddingsApiKey: null },
        'VIP price',
        5,
        { agentId: empAgent.id }
      );
      const connKnowledge = await retrieveKnowledge(
        accountA,
        { embeddingsApiKey: null },
        'VIP price',
        5,
        { agentId: connAgent.id }
      );
      expect(empKnowledge).toHaveLength(1);
      expect(connKnowledge).toHaveLength(0);

      // 6. Soft-archive preserves agent row
      expect(await archiveAiAgent(accountA, ownerA, empAgent.id)).toBe(true);
      const { rows: archRows } = await pool.query<{ archived_at: string | null }>(
        `SELECT archived_at::text FROM public.ai_agents WHERE id = $1`,
        [empAgent.id]
      );
      expect(archRows[0]?.archived_at).toBeTruthy();
    });

    it('enforces RBAC, hides API keys, duplicates safely, and runs safe test simulation', async () => {
      const { GET, POST } = await import('@/app/api/ai/agents/route');
      const { POST: dupPost } = await import('@/app/api/ai/agents/[id]/duplicate/route');
      const { POST: testPost } = await import('@/app/api/ai/agents/[id]/test/route');

      // Agent role cannot create AI agents
      mockAuth.role = 'agent';
      const unauth = await POST(
        new Request('http://localhost/api/ai/agents', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'X', model: 'gpt-5.4-mini', api_key: 'sk-1' }),
        })
      );
      expect(unauth.status).toBe(403);

      mockAuth.role = 'owner';
      const createRes = await POST(
        new Request('http://localhost/api/ai/agents', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'Support Bot',
            provider: 'openai',
            model: 'gpt-5.4-mini',
            api_key: 'sk-secret-raw-value',
            reply_mode: 'draft',
          }),
        })
      );
      expect(createRes.status).toBe(201);
      const createdJson = (await createRes.json()) as { agent: Record<string, unknown> };
      expect(JSON.stringify(createdJson)).not.toContain('sk-secret-raw-value');
      const agentId = createdJson.agent.id as string;

      const listRes = await GET(new Request('http://localhost/api/ai/agents'));
      const listJson = await listRes.json();
      expect(JSON.stringify(listJson)).not.toContain('sk-secret-raw-value');

      const dupRes = await dupPost(
        new Request(`http://localhost/api/ai/agents/${agentId}/duplicate`, { method: 'POST' }),
        { params: Promise.resolve({ id: agentId }) }
      );
      expect(dupRes.status).toBe(201);
      const dupJson = (await dupRes.json()) as { agent: { reply_mode: string; is_active: boolean } };
      expect(dupJson.agent.reply_mode).toBe('disabled');
      expect(dupJson.agent.is_active).toBe(false);

      // Safe simulation test with mocked OpenAI response
      const origFetch = globalThis.fetch;
      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Simulated reply from Support Bot' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          { status: 200 }
        )
      ) as typeof fetch;

      try {
        const simRes = await testPost(
          new Request(`http://localhost/api/ai/agents/${agentId}/test`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ message: 'Hi, how can you help?' }),
          }),
          { params: Promise.resolve({ id: agentId }) }
        );
        expect(simRes.status).toBe(200);
        const simJson = (await simRes.json()) as {
          simulated: boolean;
          whatsappSent: boolean;
          crmModified: boolean;
          reply: string;
        };
        expect(simJson.simulated).toBe(true);
        expect(simJson.whatsappSent).toBe(false);
        expect(simJson.crmModified).toBe(false);
        expect(simJson.reply).toBe('Simulated reply from Support Bot');
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  }
);
