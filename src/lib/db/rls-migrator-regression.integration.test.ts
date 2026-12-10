import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runNativeMigrations } from './migrate';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

describe('Restricted Migrator & Runtime RLS Regression (0001-0020)', () => {
  let pgDir = '';
  let port = 0;
  let adminPool: Pool;
  let migratorUrl = '';
  let appUrl = '';
  const dbName = 'businzcalls_rls_reg';

  beforeAll(async () => {
    pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-rls-reg-'));
    port = await getFreePort();
    execFileSync('initdb', ['-D', pgDir, '-U', 'postgres', '-A', 'trust'], {
      stdio: 'ignore',
    });
    execFileSync(
      'pg_ctl',
      [
        '-D',
        pgDir,
        '-o',
        `-p ${port} -k ${pgDir}`,
        '-l',
        path.join(pgDir, 'pg.log'),
        'start',
      ],
      { stdio: 'ignore' }
    );

    const basePool = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres`,
    });
    await basePool.query(`CREATE ROLE businzcalls_migrator LOGIN PASSWORD 'mig' NOSUPERUSER NOBYPASSRLS`);
    await basePool.query(`CREATE ROLE businzcalls_app LOGIN PASSWORD 'app' NOSUPERUSER NOBYPASSRLS`);
    await basePool.query(`CREATE ROLE businzcalls_admin LOGIN PASSWORD 'adm' NOSUPERUSER NOBYPASSRLS`);
    await basePool.query(`CREATE ROLE businzcalls_auth LOGIN PASSWORD 'auth' NOSUPERUSER NOBYPASSRLS`);
    await basePool.query(`CREATE ROLE businzcalls_worker LOGIN PASSWORD 'wrk' NOSUPERUSER NOBYPASSRLS`);
    await basePool.query(`CREATE ROLE businzcalls_webhook LOGIN PASSWORD 'whk' NOSUPERUSER NOBYPASSRLS`);
    await basePool.query(`CREATE DATABASE ${dbName} OWNER businzcalls_migrator`);
    await basePool.end();

    adminPool = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/${dbName}`,
    });
    await adminPool.query(`GRANT ALL ON SCHEMA public TO businzcalls_migrator`);
    await adminPool.query(`GRANT USAGE ON SCHEMA public TO businzcalls_app`);

    migratorUrl = `postgresql://businzcalls_migrator:mig@127.0.0.1:${port}/${dbName}`;
    appUrl = `postgresql://businzcalls_app:app@127.0.0.1:${port}/${dbName}`;
  }, 30000);

  afterAll(async () => {
    await adminPool?.end().catch(() => {});
    if (pgDir) {
      try {
        execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], {
          stdio: 'ignore',
        });
      } catch {
        // ignore
      }
      fs.rmSync(pgDir, { recursive: true, force: true });
    }
  });

  it('runs 0018 backfill and 0014-0020 policies under NOSUPERUSER NOBYPASSRLS migrator and isolates two workspaces under businzcalls_app', async () => {
    const migrationsDir = path.join(process.cwd(), 'db', 'migrations');
    const allFiles = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    // 1. Apply 0001-0013 first via restricted migrator role (simulating pre-rehearsal DB)
    const preDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-pre-'));
    for (const f of allFiles.filter((name) => name < '0014')) {
      fs.copyFileSync(path.join(migrationsDir, f), path.join(preDir, f));
    }

    const firstPre = await runNativeMigrations({
      connectionString: migratorUrl,
      migrationsDir: preDir,
      expectedDatabase: dbName,
    });
    expect(firstPre.database).toBe(dbName);
    expect(firstPre.user).toBe('businzcalls_migrator');
    expect(firstPre.applied.length).toBeGreaterThanOrEqual(13);

    // 2. Seed two populated workspaces (Tenant A and Tenant B)
    const acctA = crypto.randomUUID();
    const acctB = crypto.randomUUID();
    const userA = crypto.randomUUID();
    const empA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    const waA = crypto.randomUUID();
    const waB = crypto.randomUUID();

    await adminPool.query(
      `INSERT INTO public.accounts (id, name) VALUES ($1, 'Tenant A Co'), ($2, 'Tenant B Co')`,
      [acctA, acctB]
    );
    await adminPool.query(
      `INSERT INTO public.users (id, email, password_hash)
       VALUES ($1, 'owner-a@test.local', 'h'), ($2, 'emp-a@test.local', 'h'), ($3, 'owner-b@test.local', 'h')`,
      [userA, empA, userB]
    );
    await adminPool.query(
      `INSERT INTO public.profiles (user_id, account_id, account_role, full_name, email)
       VALUES
         ($1, $4, 'owner', 'Owner A', 'owner-a@test.local'),
         ($2, $4, 'agent', 'Emp A', 'emp-a@test.local'),
         ($3, $5, 'owner', 'Owner B', 'owner-b@test.local')`,
      [userA, empA, userB, acctA, acctB]
    );
    await adminPool.query(
      `INSERT INTO public.whatsapp_config (id, account_id, user_id, display_name, phone_number_id, access_token, status, is_active)
       VALUES
         ($1, $3, $5, 'VRM Production Line', 'pn-vrm-a', 'enc-tok-a', 'connected', true),
         ($2, $4, $6, 'Tenant B Line', 'pn-b', 'enc-tok-b', 'connected', true)`,
      [waA, waB, acctA, acctB, userA, userB]
    );
    await adminPool.query(
      `INSERT INTO public.whatsapp_account_assignments (account_id, whatsapp_config_id, user_id)
       VALUES ($1, $2, $3)`,
      [acctA, waA, empA]
    );
    await adminPool.query(
      `INSERT INTO public.ai_configs (account_id, whatsapp_config_id, provider, model, api_key, reply_mode, auto_reply_enabled)
       VALUES ($1, $2, 'openai', 'gpt-4o-mini', 'enc-ai-key', 'disabled', false)`,
      [acctA, waA]
    );

    // 3. Apply remaining migrations (0014-0020) as restricted businzcalls_migrator
    const phaseTwo = await runNativeMigrations({
      connectionString: migratorUrl,
      migrationsDir,
      expectedDatabase: dbName,
    });
    expect(phaseTwo.applied).toContain('0018_employee_access_and_human_takeover.sql');
    expect(phaseTwo.applied).toContain('0020_fix_rls_policies_and_grants.sql');

    // Verify 0018 backfilled all 3 profiles across both workspaces & preserved WhatsApp assignment
    const empRes = await adminPool.query<{
      account_id: string;
      user_id: string;
      role: string;
      assigned_whatsapp_config_ids: string[];
    }>(`SELECT account_id, user_id, role, assigned_whatsapp_config_ids FROM public.workspace_employees`);
    expect(empRes.rows).toHaveLength(3);
    const empARow = empRes.rows.find((r) => r.user_id === empA);
    expect(empARow?.assigned_whatsapp_config_ids).toEqual([waA]);

    // 4. Second migration execution (idempotency check) -> zero duplicates, preserved disabled AI & VRM connection
    const secondPass = await runNativeMigrations({
      connectionString: migratorUrl,
      migrationsDir,
      expectedDatabase: dbName,
      reapplyAll: true,
    });
    expect(secondPass.applied.length).toBe(allFiles.length);

    const empCountAfter = await adminPool.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM public.workspace_employees`
    );
    expect(empCountAfter.rows[0].c).toBe(3);

    const waCheck = await adminPool.query<{ status: string; access_token: string }>(
      `SELECT status, access_token FROM public.whatsapp_config WHERE id = $1`,
      [waA]
    );
    expect(waCheck.rows[0]).toEqual({ status: 'connected', access_token: 'enc-tok-a' });

    const aiCheck = await adminPool.query<{ reply_mode: string; auto_reply_enabled: boolean }>(
      `SELECT reply_mode, auto_reply_enabled FROM public.ai_configs WHERE account_id = $1`,
      [acctA]
    );
    expect(aiCheck.rows[0]).toEqual({ reply_mode: 'disabled', auto_reply_enabled: false });

    // 5. Verify runtime businzcalls_app role: fail-closed when missing tenant context + cross-tenant isolation
    const appPool = new Pool({ connectionString: appUrl });
    const appClient = await appPool.connect();
    try {
      // Missing tenant context -> 0 rows and INSERT rejected by RLS
      await appClient.query('BEGIN');
      const noCtxRows = await appClient.query(`SELECT * FROM public.workspace_employees`);
      expect(noCtxRows.rows).toHaveLength(0);
      await expect(
        appClient.query(
          `INSERT INTO public.lead_automation_settings (account_id, mode) VALUES ($1, 'disabled')`,
          [acctA]
        )
      ).rejects.toThrow(/row-level security/i);
      await appClient.query('ROLLBACK');

      // Tenant A context -> can insert & read Phase L1/L2/L3/M tables, never sees Tenant B
      await appClient.query('BEGIN');
      await appClient.query(`SELECT set_config('app.account_id', $1, true)`, [acctA]);
      await appClient.query(
        `INSERT INTO public.lead_automation_settings (account_id, mode) VALUES ($1, 'disabled')`,
        [acctA]
      );
      await appClient.query(
        `INSERT INTO public.quotation_automation_settings (account_id, mode) VALUES ($1, 'disabled')`,
        [acctA]
      );
      await appClient.query(
        `INSERT INTO public.integration_automation_rules (account_id, name, trigger_event, action_type)
         VALUES ($1, 'Rule A', 'lead.created', 'prepare_template_message')`,
        [acctA]
      );
      const aEmps = await appClient.query(`SELECT account_id FROM public.workspace_employees`);
      expect(aEmps.rows.every((r) => r.account_id === acctA)).toBe(true);
      expect(aEmps.rows).toHaveLength(2);
      await appClient.query('COMMIT');

      // Tenant B context -> sees 0 of Tenant A's rows
      await appClient.query('BEGIN');
      await appClient.query(`SELECT set_config('app.account_id', $1, true)`, [acctB]);
      const bLeads = await appClient.query(`SELECT * FROM public.lead_automation_settings`);
      const bQuots = await appClient.query(`SELECT * FROM public.quotation_automation_settings`);
      const bRules = await appClient.query(`SELECT * FROM public.integration_automation_rules`);
      const bEmps = await appClient.query(`SELECT account_id FROM public.workspace_employees`);
      expect(bLeads.rows).toHaveLength(0);
      expect(bQuots.rows).toHaveLength(0);
      expect(bRules.rows).toHaveLength(0);
      expect(bEmps.rows).toHaveLength(1);
      expect(bEmps.rows[0].account_id).toBe(acctB);
      await appClient.query('COMMIT');
    } finally {
      appClient.release();
      await appPool.end();
    }

    // 6. Verify failing migration rolls back atomically with zero partial schema changes
    const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-bad-'));
    fs.writeFileSync(
      path.join(badDir, '0099_bad_test.sql'),
      `CREATE TABLE public.should_not_exist (id INT);\nSELECT * FROM public.nonexistent_table_xyz;`
    );
    await expect(
      runNativeMigrations({ connectionString: migratorUrl, migrationsDir: badDir })
    ).rejects.toThrow();
    const partialTbl = await adminPool.query<{ t: string | null }>(
      `SELECT to_regclass('public.should_not_exist')::text AS t`
    );
    expect(partialTbl.rows[0].t).toBeNull();

    fs.rmSync(preDir, { recursive: true, force: true });
    fs.rmSync(badDir, { recursive: true, force: true });
  }, 30000);
});
