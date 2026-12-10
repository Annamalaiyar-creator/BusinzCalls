import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 55450));
    });
    srv.on('error', reject);
  });
}

describe.skipIf(!hasLocalPostgres())(
  'Phase K — Universal Integrations RLS & Tool Execution under businzcalls_app',
  () => {
    let tmpDir = '';
    let port = 55450;
    let adminPool: Pool;
    let appPool: Pool;

    const accA = crypto.randomUUID();
    const accB = crypto.randomUUID();
    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();

    beforeAll(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-phasek-'));
      port = await getFreePort();
      execFileSync(
        'initdb',
        ['-D', tmpDir, '--username=postgres', '--auth=trust', '--encoding=UTF8'],
        { stdio: 'ignore' }
      );
      execFileSync(
        'pg_ctl',
        ['-D', tmpDir, '-l', path.join(tmpDir, 'pg.log'), '-o', `-p ${port} -k ${tmpDir}`, 'start'],
        { stdio: 'ignore' }
      );

      adminPool = new Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres' });
      await adminPool.query(
        `DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_migrator') THEN
            CREATE ROLE businzcalls_migrator LOGIN PASSWORD 'mig_pass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
            CREATE ROLE businzcalls_app LOGIN PASSWORD 'app_pass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_admin') THEN
            CREATE ROLE businzcalls_admin LOGIN PASSWORD 'adm_pass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_auth') THEN
            CREATE ROLE businzcalls_auth LOGIN PASSWORD 'auth_pass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_worker') THEN
            CREATE ROLE businzcalls_worker LOGIN PASSWORD 'wrk_pass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_webhook') THEN
            CREATE ROLE businzcalls_webhook LOGIN PASSWORD 'whk_pass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
          END IF;
        END $$;`
      );

      const migDir = path.resolve(process.cwd(), 'db/migrations');
      for (const file of fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort()) {
        const sql = fs.readFileSync(path.join(migDir, file), 'utf8');
        await adminPool.query(sql);
      }

      appPool = new Pool({
        host: '127.0.0.1',
        port,
        user: 'businzcalls_app',
        password: 'app_pass',
        database: 'postgres',
      });

      await adminPool.query(
        `INSERT INTO public.accounts (id, name) VALUES ($1, 'Workspace A'), ($2, 'Workspace B')`,
        [accA, accB]
      );
      await adminPool.query(
        `INSERT INTO public.users (id, email, password_hash) VALUES ($1, 'a@test.local', 'h'), ($2, 'b@test.local', 'h')`,
        [userA, userB]
      );
      await adminPool.query(
        `INSERT INTO public.profiles (user_id, account_id, account_role, full_name) VALUES ($1, $2, 'owner', 'Owner A'), ($3, $4, 'owner', 'Owner B')`,
        [userA, accA, userB, accB]
      );
    }, 30_000);

    afterAll(async () => {
      await appPool?.end();
      await adminPool?.end();
      if (tmpDir) {
        try {
          execFileSync('pg_ctl', ['-D', tmpDir, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
        } catch {}
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('enforces strict tenant RLS across two workspaces for integrations, tools, approvals, and execution logs', async () => {
      const intIdA = crypto.randomUUID();
      const toolIdA = crypto.randomUUID();

      await adminPool.query(
        `INSERT INTO public.integrations (id, account_id, name, provider, connection_method, app_type, base_url, auth_type, encrypted_credentials, status)
         VALUES ($1, $2, 'ERP A', 'custom_rest', 'rest_api', 'erp', 'https://erp-a.example.com', 'bearer', 'enc', 'connected')`,
        [intIdA, accA]
      );
      await adminPool.query(
        `INSERT INTO public.integration_tools (id, account_id, integration_id, name, http_method, endpoint_path, risk_level, is_approved, is_enabled)
         VALUES ($1, $2, $3, 'check_stock', 'GET', '/stock', 'read_only', true, true)`,
        [toolIdA, accA, intIdA]
      );
      await adminPool.query(
        `INSERT INTO public.integration_tool_executions (account_id, integration_id, tool_id, status, sanitized_input)
         VALUES ($1, $2, $3, 'success', '{"sku":"1"}'::jsonb)`,
        [accA, intIdA, toolIdA]
      );

      const client = await appPool.connect();
      try {
        // Workspace B cannot see Workspace A's integration, tool, or logs
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.account_id', $1, true)`, [accB]);
        const intRes = await client.query(`SELECT id FROM public.integrations`);
        const toolRes = await client.query(`SELECT id FROM public.integration_tools`);
        const execRes = await client.query(`SELECT id FROM public.integration_tool_executions`);
        await client.query('COMMIT');

        expect(intRes.rows).toHaveLength(0);
        expect(toolRes.rows).toHaveLength(0);
        expect(execRes.rows).toHaveLength(0);

        // Workspace A sees its own records
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.account_id', $1, true)`, [accA]);
        const intResA = await client.query(`SELECT id FROM public.integrations`);
        const toolResA = await client.query(`SELECT id FROM public.integration_tools`);
        await client.query('COMMIT');

        expect(intResA.rows).toHaveLength(1);
        expect(toolResA.rows).toHaveLength(1);
      } finally {
        client.release();
      }
    });

    it('enforces idempotency unique constraint on duplicate write keys and inbound event deduplication', async () => {
      const intIdA = crypto.randomUUID();
      const toolIdA = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO public.integrations (id, account_id, name, provider, connection_method, app_type, base_url, auth_type, encrypted_credentials, status)
         VALUES ($1, $2, 'CRM A', 'businz_crm', 'preset', 'crm', 'https://crm.example.com', 'bearer', 'enc', 'connected')`,
        [intIdA, accA]
      );
      await adminPool.query(
        `INSERT INTO public.integration_tools (id, account_id, integration_id, name, http_method, endpoint_path, risk_level, is_approved, is_enabled)
         VALUES ($1, $2, $3, 'create_lead', 'POST', '/leads', 'approval_required', true, true)`,
        [toolIdA, accA, intIdA]
      );

      await adminPool.query(
        `INSERT INTO public.integration_tool_executions (account_id, integration_id, tool_id, idempotency_key, status)
         VALUES ($1, $2, $3, 'idem-write-1', 'success')`,
        [accA, intIdA, toolIdA]
      );
      await expect(
        adminPool.query(
          `INSERT INTO public.integration_tool_executions (account_id, integration_id, tool_id, idempotency_key, status)
           VALUES ($1, $2, $3, 'idem-write-1', 'success')`,
          [accA, intIdA, toolIdA]
        )
      ).rejects.toThrow();

      // Inbound webhook deduplication
      await adminPool.query(
        `INSERT INTO public.integration_inbound_events (account_id, integration_id, external_event_id, event_type, status)
         VALUES ($1, $2, 'ext_evt_100', 'lead.created', 'processed')`,
        [accA, intIdA]
      );
      const dup = await adminPool.query(
        `INSERT INTO public.integration_inbound_events (account_id, integration_id, external_event_id, event_type, status)
         VALUES ($1, $2, 'ext_evt_100', 'lead.created', 'processed')
         ON CONFLICT (account_id, integration_id, external_event_id) DO NOTHING
         RETURNING id`,
        [accA, intIdA]
      );
      expect(dup.rows).toHaveLength(0);
    });
  }
);
