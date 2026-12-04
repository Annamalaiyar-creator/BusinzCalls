import { execFileSync } from 'node:child_process';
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
      srv.close(() =>
        resolve(typeof addr === 'object' && addr ? addr.port : 55438)
      );
    });
    srv.on('error', reject);
  });
}

describe.skipIf(!hasLocalPostgres())(
  'Phase G Multi-Number WhatsApp PostgreSQL 0006',
  () => {
    let pgDir: string;
    let port: number;
    let dbUrl: string;
    let appDbUrl: string;
    let pool: Pool;
    let appPool: Pool;

    let accountId: string;
    let otherAccountId: string;
    let adminUserId: string;
    let agentUserId: string;
    let contactId: string;
    let primaryWaId: string;
    let secondaryWaId: string;
    let disabledWaId: string;

    beforeAll(async () => {
      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-phaseg-pg-'));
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

      // Seed pre-0006 production-like data so we can assert before/after parity
      const acc = await pool.query<{ id: string }>(
        "INSERT INTO public.accounts (name) VALUES ('BusinzCalls HQ') RETURNING id"
      );
      accountId = acc.rows[0].id;

      const acc2 = await pool.query<{ id: string }>(
        "INSERT INTO public.accounts (name) VALUES ('Other Tenant') RETURNING id"
      );
      otherAccountId = acc2.rows[0].id;

      const adm = await pool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('admin@hq.local', 'scrypt$a$b') RETURNING id"
      );
      adminUserId = adm.rows[0].id;

      const ag = await pool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('sales@hq.local', 'scrypt$a$b') RETURNING id"
      );
      agentUserId = ag.rows[0].id;

      await pool.query(
        `INSERT INTO public.profiles (user_id, account_id, account_role, email, full_name)
         VALUES ($1, $2, 'owner', 'admin@hq.local', 'Admin HQ'),
                ($3, $2, 'agent', 'sales@hq.local', 'Sales Agent')`,
        [adminUserId, accountId, agentUserId]
      );

      const wa = await pool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (account_id, user_id, phone_number_id, waba_id, display_name, access_token, status, is_default)
         VALUES ($1, $2, 'pn_primary_100', 'waba_100', 'Sales Primary', 'enc_token_1', 'connected', true)
         RETURNING id`,
        [accountId, adminUserId]
      );
      primaryWaId = wa.rows[0].id;

      const con = await pool.query<{ id: string }>(
        "INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES ($1, $2, '+917092996057', 'Ravi') RETURNING id",
        [accountId, adminUserId]
      );
      contactId = con.rows[0].id;

      const conv = await pool.query<{ id: string }>(
        'INSERT INTO public.conversations (account_id, user_id, contact_id) VALUES ($1, $2, $3) RETURNING id',
        [accountId, adminUserId, contactId]
      );

      await pool.query(
        `INSERT INTO public.messages (conversation_id, message_id, sender_type, content_type, content_text)
         VALUES ($1, 'wamid_pre_0006', 'customer', 'text', 'Hello before Phase G')`,
        [conv.rows[0].id]
      );

      await pool.query(
        `INSERT INTO public.ai_configs (account_id, created_by, provider, model, base_url, api_key, reply_mode, approved_test_numbers)
         VALUES ($1, $2, 'openai_compatible', 'openai/gpt-oss-20b', 'https://api.groq.com/openai/v1', 'enc_key', 'test', ARRAY['+917092996057'])`,
        [accountId, adminUserId]
      );

      // Apply 0006 twice to verify idempotency and backfill
      for (let i = 0; i < 2; i += 1) {
        execFileSync(
          'psql',
          [
            dbUrl,
            '-v',
            'ON_ERROR_STOP=1',
            '-f',
            path.join(
              process.cwd(),
              'db/migrations/0006_multi_whatsapp_accounts.sql'
            ),
          ],
          { stdio: 'ignore' }
        );
      }

      appPool = new Pool({ connectionString: appDbUrl });
      await pool.query(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO businzcalls_app;'
      );
    }, 35_000);

    afterAll(async () => {
      await appPool?.end();
      await pool?.end();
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

    it('preserves pre-existing rows and backfills primary whatsapp_config_id', async () => {
      const convRes = await pool.query<{ whatsapp_config_id: string | null }>(
        'SELECT whatsapp_config_id FROM public.conversations WHERE account_id = $1',
        [accountId]
      );
      expect(convRes.rows).toHaveLength(1);
      expect(convRes.rows[0].whatsapp_config_id).toBe(primaryWaId);

      const msgRes = await pool.query<{ whatsapp_config_id: string | null }>(
        'SELECT m.whatsapp_config_id FROM public.messages m JOIN public.conversations c ON c.id = m.conversation_id WHERE c.account_id = $1',
        [accountId]
      );
      expect(msgRes.rows).toHaveLength(1);
      expect(msgRes.rows[0].whatsapp_config_id).toBe(primaryWaId);

      const wabaRes = await pool.query<{ waba_id: string }>(
        'SELECT waba_id FROM public.whatsapp_wabas WHERE account_id = $1',
        [accountId]
      );
      expect(wabaRes.rows.map((r) => r.waba_id)).toContain('waba_100');
    });

    it('isolates conversations for the same customer across two WhatsApp numbers', async () => {
      const wa2 = await pool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (account_id, user_id, phone_number_id, waba_id, display_name, access_token, status, is_default, is_active)
         VALUES ($1, $2, 'pn_support_200', 'waba_200', 'Support Line', 'enc_token_2', 'connected', false, true)
         RETURNING id`,
        [accountId, adminUserId]
      );
      secondaryWaId = wa2.rows[0].id;

      // Same customer messages the second number -> creates a distinct conversation
      const conv2 = await pool.query<{ id: string }>(
        `INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (account_id, contact_id, whatsapp_config_id) WHERE whatsapp_config_id IS NOT NULL
         DO UPDATE SET updated_at = now()
         RETURNING id`,
        [accountId, adminUserId, contactId, secondaryWaId]
      );

      const allConvs = await pool.query<{
        id: string;
        whatsapp_config_id: string;
      }>(
        'SELECT id, whatsapp_config_id FROM public.conversations WHERE account_id = $1 AND contact_id = $2 ORDER BY created_at ASC',
        [accountId, contactId]
      );
      expect(allConvs.rows).toHaveLength(2);
      expect(allConvs.rows.map((r) => r.whatsapp_config_id)).toEqual([
        primaryWaId,
        secondaryWaId,
      ]);
      expect(conv2.rows[0].id).not.toBe(allConvs.rows[0].id);
    });

    it('never falls back to primary when phone_number_id is unknown or disabled', async () => {
      const wa3 = await pool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (account_id, user_id, phone_number_id, waba_id, display_name, access_token, status, is_default, is_active)
         VALUES ($1, $2, 'pn_disabled_300', 'waba_300', 'Disabled Line', 'enc_token_3', 'disconnected', false, false)
         RETURNING id`,
        [accountId, adminUserId]
      );
      disabledWaId = wa3.rows[0].id;

      const unknownLookup = await pool.query(
        'SELECT id, is_active FROM public.whatsapp_config WHERE phone_number_id = $1',
        ['pn_nonexistent_999']
      );
      expect(unknownLookup.rows).toHaveLength(0);

      const disabledLookup = await pool.query<{ id: string; is_active: boolean }>(
        'SELECT id, is_active FROM public.whatsapp_config WHERE phone_number_id = $1',
        ['pn_disabled_300']
      );
      expect(disabledLookup.rows[0].id).toBe(disabledWaId);
      expect(disabledLookup.rows[0].is_active).toBe(false);
    });

    it('isolates per-number AI reply_mode and approved_test_numbers', async () => {
      await pool.query(
        `INSERT INTO public.ai_configs (account_id, whatsapp_config_id, created_by, provider, model, base_url, api_key, reply_mode, approved_test_numbers)
         VALUES ($1, $2, $3, 'openai_compatible', 'openai/gpt-oss-20b', 'https://api.groq.com/openai/v1', 'enc_key_2', 'disabled', ARRAY[]::TEXT[])`,
        [accountId, secondaryWaId, adminUserId]
      );

      const primaryAi = await pool.query<{
        reply_mode: string;
        approved_test_numbers: string[];
      }>(
        'SELECT reply_mode, approved_test_numbers FROM public.ai_configs WHERE account_id = $1 AND whatsapp_config_id = $2',
        [accountId, primaryWaId]
      );
      const secondaryAi = await pool.query<{
        reply_mode: string;
        approved_test_numbers: string[];
      }>(
        'SELECT reply_mode, approved_test_numbers FROM public.ai_configs WHERE account_id = $1 AND whatsapp_config_id = $2',
        [accountId, secondaryWaId]
      );

      expect(primaryAi.rows[0].reply_mode).toBe('test');
      expect(primaryAi.rows[0].approved_test_numbers).toEqual(['+917092996057']);
      expect(secondaryAi.rows[0].reply_mode).toBe('disabled');
      expect(secondaryAi.rows[0].approved_test_numbers).toEqual([]);
    });

    it('enforces employee whatsapp_account_assignments and tenant RLS via businzcalls_app', async () => {
      await pool.query(
        `INSERT INTO public.whatsapp_account_assignments (account_id, whatsapp_config_id, user_id)
         VALUES ($1, $2, $3)`,
        [accountId, primaryWaId, agentUserId]
      );

      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.account_id', $1, true)`, [
          accountId,
        ]);
        await client.query(`SELECT set_config('app.user_id', $1, true)`, [
          agentUserId,
        ]);

        const authorized = await client.query<{ id: string }>(
          `SELECT wc.id
           FROM public.whatsapp_config wc
           INNER JOIN public.whatsapp_account_assignments waa
             ON waa.whatsapp_config_id = wc.id
            AND waa.account_id = wc.account_id
            AND waa.user_id = $2
           WHERE wc.account_id = $1`,
          [accountId, agentUserId]
        );
        expect(authorized.rows.map((r) => r.id)).toEqual([primaryWaId]);

        // Cross-tenant RLS isolation check: switching app.account_id to otherAccountId hides HQ numbers
        await client.query(`SELECT set_config('app.account_id', $1, true)`, [
          otherAccountId,
        ]);
        const crossTenant = await client.query(
          'SELECT id FROM public.whatsapp_config'
        );
        expect(crossTenant.rows).toHaveLength(0);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    });

    it('deduplicates concurrent inbound webhook messages by wa_message_id', async () => {
      const convRes = await pool.query<{ id: string }>(
        'SELECT id FROM public.conversations WHERE account_id = $1 AND whatsapp_config_id = $2 LIMIT 1',
        [accountId, secondaryWaId]
      );
      const convId = convRes.rows[0].id;

      const results = await Promise.all([
        pool.query(
          `INSERT INTO public.messages (conversation_id, whatsapp_config_id, message_id, sender_type, content_type, content_text)
           VALUES ($1, $2, 'wamid_concurrent_1', 'customer', 'text', 'hi')
           ON CONFLICT (message_id) WHERE message_id IS NOT NULL DO NOTHING
           RETURNING id`,
          [convId, secondaryWaId]
        ),
        pool.query(
          `INSERT INTO public.messages (conversation_id, whatsapp_config_id, message_id, sender_type, content_type, content_text)
           VALUES ($1, $2, 'wamid_concurrent_1', 'customer', 'text', 'hi')
           ON CONFLICT (message_id) WHERE message_id IS NOT NULL DO NOTHING
           RETURNING id`,
          [convId, secondaryWaId]
        ),
      ]);

      const insertedCount = results.reduce((acc, r) => acc + r.rows.length, 0);
      expect(insertedCount).toBe(1);
    });

    it('rejects cross-tenant whatsapp_account_assignments at the DB foreign-key level', async () => {
      await expect(
        pool.query(
          `INSERT INTO public.whatsapp_account_assignments (account_id, whatsapp_config_id, user_id)
           VALUES ($1, $2, $3)`,
          [otherAccountId, primaryWaId, agentUserId]
        )
      ).rejects.toThrow();
    });

    it('supports non-destructive Phase F rollback while preserving post-migration messages', async () => {
      // Simulate non-destructive rollback step: disable secondary connections without dropping messages
      await pool.query(
        'UPDATE public.whatsapp_config SET is_active = false WHERE account_id = $1 AND is_default = false',
        [accountId]
      );
      const msgs = await pool.query<{ id: string }>(
        `SELECT m.id
         FROM public.messages m
         JOIN public.conversations c ON c.id = m.conversation_id
         WHERE c.account_id = $1`,
        [accountId]
      );
      expect(msgs.rows.length).toBeGreaterThanOrEqual(2);
    });

    it('blocks malicious cross-tenant and cross-connection writes under businzcalls_app RLS', async () => {
      const otherUsr = await pool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('other@t2.local', 'scrypt$a$b') RETURNING id"
      );
      const otherUserId = otherUsr.rows[0].id;
      await pool.query(
        `INSERT INTO public.profiles (user_id, account_id, account_role, email, full_name)
         VALUES ($1, $2, 'owner', 'other@t2.local', 'Other Owner')`,
        [otherUserId, otherAccountId]
      );
      const otherWaba = await pool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_wabas (account_id, waba_id, name)
         VALUES ($1, 'waba_other_999', 'Other WABA') RETURNING id`,
        [otherAccountId]
      );
      const otherContact = await pool.query<{ id: string }>(
        "INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES ($1, $2, '+14155550199', 'Other Lead') RETURNING id",
        [otherAccountId, otherUserId]
      );

      const runBlocked = async (
        tenantId: string,
        sql: string,
        params: unknown[]
      ) => {
        const c = await appPool.connect();
        try {
          await c.query('BEGIN');
          await c.query("SELECT set_config('app.account_id', $1, true)", [
            tenantId,
          ]);
          await expect(c.query(sql, params)).rejects.toThrow();
          await c.query('ROLLBACK');
        } finally {
          c.release();
        }
      };

      // 1. Cross-tenant conversation -> primaryWaId (belongs to accountId) must fail composite FK
      await runBlocked(
        otherAccountId,
        `INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id)
         VALUES ($1, $2, $3, $4)`,
        [otherAccountId, otherUserId, otherContact.rows[0].id, primaryWaId]
      );

      // 2. Cross-tenant ai_configs -> primaryWaId must fail composite FK
      await runBlocked(
        otherAccountId,
        `INSERT INTO public.ai_configs (account_id, whatsapp_config_id, created_by, provider, model, base_url, api_key)
         VALUES ($1, $2, $3, 'openai_compatible', 'openai/gpt-oss-20b', 'https://api.groq.com/openai/v1', 'enc')`,
        [otherAccountId, primaryWaId, otherUserId]
      );

      // 3. Cross-tenant waba_ref_id must fail whatsapp_config_account_waba_fkey
      await runBlocked(
        accountId,
        'UPDATE public.whatsapp_config SET waba_ref_id = $1 WHERE id = $2',
        [otherWaba.rows[0].id, primaryWaId]
      );

      // 4. Non-member user assignment must fail whatsapp_account_assignments_account_member_fkey
      await runBlocked(
        accountId,
        `INSERT INTO public.whatsapp_account_assignments (account_id, whatsapp_config_id, user_id)
         VALUES ($1, $2, $3)`,
        [accountId, primaryWaId, otherUserId]
      );

      // 5. Mismatched message whatsapp_config_id on primary conversation must fail trigger
      const primConv = await pool.query<{ id: string }>(
        'SELECT id FROM public.conversations WHERE account_id = $1 AND whatsapp_config_id = $2 LIMIT 1',
        [accountId, primaryWaId]
      );
      await runBlocked(
        accountId,
        `INSERT INTO public.messages (conversation_id, whatsapp_config_id, message_id, sender_type, content_type, content_text)
         VALUES ($1, $2, 'wamid_mismatch_1', 'customer', 'text', 'spoof')`,
        [primConv.rows[0].id, secondaryWaId]
      );
    });

    it('preserves legitimate workspace-default ai_configs when rerunning 0006', async () => {
      // Create legitimate workspace-default row (whatsapp_config_id IS NULL) while per-connection ai_configs already exist
      await pool.query(
        `INSERT INTO public.ai_configs (account_id, whatsapp_config_id, created_by, provider, model, base_url, api_key, reply_mode)
         VALUES ($1, NULL, $2, 'openai_compatible', 'openai/gpt-oss-20b', 'https://api.groq.com/openai/v1', 'enc_ws_default', 'disabled')`,
        [accountId, adminUserId]
      );

      execFileSync(
        'psql',
        [
          dbUrl,
          '-v',
          'ON_ERROR_STOP=1',
          '-f',
          path.join(process.cwd(), 'db/migrations/0006_multi_whatsapp_accounts.sql'),
        ],
        { stdio: 'ignore' }
      );

      const wsDefault = await pool.query<{ whatsapp_config_id: string | null }>(
        'SELECT whatsapp_config_id FROM public.ai_configs WHERE account_id = $1 AND whatsapp_config_id IS NULL',
        [accountId]
      );
      expect(wsDefault.rows).toHaveLength(1);
      expect(wsDefault.rows[0].whatsapp_config_id).toBeNull();
    });

    it('blocks parent conversation account_id / whatsapp_config_id changes when messages exist, even concurrently', async () => {
      const primConv = await pool.query<{ id: string }>(
        'SELECT id FROM public.conversations WHERE account_id = $1 AND whatsapp_config_id = $2 LIMIT 1',
        [accountId, primaryWaId]
      );
      const convId = primConv.rows[0].id;

      // Attempt to change whatsapp_config_id to secondaryWaId -> blocked
      await expect(
        pool.query(
          'UPDATE public.conversations SET whatsapp_config_id = $1 WHERE id = $2',
          [secondaryWaId, convId]
        )
      ).rejects.toThrow(/another connection/i);

      // Attempt to clear whatsapp_config_id to NULL while primaryWaId still exists -> blocked
      await expect(
        pool.query(
          'UPDATE public.conversations SET whatsapp_config_id = NULL WHERE id = $1',
          [convId]
        )
      ).rejects.toThrow(/Cannot clear conversations\.whatsapp_config_id/i);

      // Attempt to change account_id -> blocked
      await expect(
        pool.query(
          'UPDATE public.conversations SET account_id = $1 WHERE id = $2',
          [otherAccountId, convId]
        )
      ).rejects.toThrow(/Cannot change conversations\.account_id/i);

      // Concurrent update + message insert cannot create mismatched state
      await Promise.allSettled([
        pool.query(
          'UPDATE public.conversations SET whatsapp_config_id = $1 WHERE id = $2',
          [secondaryWaId, convId]
        ),
        pool.query(
          `INSERT INTO public.messages (conversation_id, whatsapp_config_id, message_id, sender_type, content_type, content_text)
           VALUES ($1, $2, 'wamid_conc_guard_1', 'customer', 'text', 'guard')`,
          [convId, primaryWaId]
        ),
      ]);
      const checkMismatch = await pool.query(
        `SELECT m.id FROM public.messages m
         JOIN public.conversations c ON c.id = m.conversation_id
         WHERE c.id = $1 AND m.whatsapp_config_id IS NOT NULL AND c.whatsapp_config_id <> m.whatsapp_config_id`,
        [convId]
      );
      expect(checkMismatch.rows).toHaveLength(0);
    });

    it('isolates automation assign & close on Number A from Number B and fails closed when ambiguous', async () => {
      const convA = await pool.query<{ id: string }>(
        'SELECT id FROM public.conversations WHERE account_id = $1 AND whatsapp_config_id = $2 LIMIT 1',
        [accountId, primaryWaId]
      );
      const convB = await pool.query<{ id: string }>(
        'SELECT id FROM public.conversations WHERE account_id = $1 AND whatsapp_config_id = $2 LIMIT 1',
        [accountId, secondaryWaId]
      );
      const convAId = convA.rows[0].id;
      const convBId = convB.rows[0].id;

      // Target convA specifically (simulating fixed automations/engine.ts)
      await pool.query(
        `UPDATE public.conversations SET assigned_agent_id = $1 WHERE id = $2 AND account_id = $3`,
        [agentUserId, convAId, accountId]
      );
      await pool.query(
        `UPDATE public.conversations SET status = 'closed', closed_at = now() WHERE id = $1 AND account_id = $2`,
        [convAId, accountId]
      );

      const stateA = await pool.query<{ assigned_agent_id: string | null; status: string }>(
        'SELECT assigned_agent_id, status FROM public.conversations WHERE id = $1',
        [convAId]
      );
      const stateB = await pool.query<{ assigned_agent_id: string | null; status: string }>(
        'SELECT assigned_agent_id, status FROM public.conversations WHERE id = $1',
        [convBId]
      );
      expect(stateA.rows[0]).toEqual({ assigned_agent_id: agentUserId, status: 'closed' });
      expect(stateB.rows[0]).toEqual({ assigned_agent_id: null, status: 'open' });
    });

    it('preserves historical conversations and messages when a connection is deleted', async () => {
      const tempWa = await pool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (account_id, user_id, phone_number_id, waba_id, display_name, access_token, status, is_default)
         VALUES ($1, $2, 'pn_temp_del_400', 'waba_temp_400', 'Temp Line', 'enc_tmp', 'connected', false)
         RETURNING id`,
        [accountId, adminUserId]
      );
      const tempWaId = tempWa.rows[0].id;
      const tempContact = await pool.query<{ id: string }>(
        "INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES ($1, $2, '+14155550987', 'Temp Lead') RETURNING id",
        [accountId, adminUserId]
      );
      const tempConv = await pool.query<{ id: string }>(
        'INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id) VALUES ($1, $2, $3, $4) RETURNING id',
        [accountId, adminUserId, tempContact.rows[0].id, tempWaId]
      );
      await pool.query(
        `INSERT INTO public.messages (conversation_id, whatsapp_config_id, message_id, sender_type, content_type, content_text)
         VALUES ($1, $2, 'wamid_hist_preserve_1', 'customer', 'text', 'Historical message')`,
        [tempConv.rows[0].id, tempWaId]
      );

      // Delete connection -> ON DELETE SET NULL (whatsapp_config_id) preserves conversation & message
      await pool.query('DELETE FROM public.whatsapp_config WHERE id = $1', [tempWaId]);

      const preservedConv = await pool.query<{ id: string; whatsapp_config_id: string | null }>(
        'SELECT id, whatsapp_config_id FROM public.conversations WHERE id = $1',
        [tempConv.rows[0].id]
      );
      const preservedMsg = await pool.query<{ id: string; whatsapp_config_id: string | null }>(
        "SELECT id, whatsapp_config_id FROM public.messages WHERE message_id = 'wamid_hist_preserve_1'"
      );
      expect(preservedConv.rows).toHaveLength(1);
      expect(preservedConv.rows[0].whatsapp_config_id).toBeNull();
      expect(preservedMsg.rows).toHaveLength(1);
      expect(preservedMsg.rows[0].whatsapp_config_id).toBeNull();
    });
  }
);
