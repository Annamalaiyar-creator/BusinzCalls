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
        resolve(typeof addr === 'object' && addr ? addr.port : 55440)
      );
    });
    srv.on('error', reject);
  });
}

describe.skipIf(!hasLocalPostgres())(
  'Phase I1 Migration 0011, Feature Flags & QR Session RLS',
  () => {
    let pgDir: string;
    let port: number;
    let dbUrl: string;
    let appDbUrl: string;
    let pool: Pool;

    let accountA: string;
    let accountB: string;
    let userA: string;
    let userB: string;
    let vrmConfigA: string;

    const origDatabaseUrl = process.env.DATABASE_URL;
    const origMockFlag = process.env.ENABLE_MOCK_QR_PROVIDER;

    beforeAll(async () => {
      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-phasei1-pg-'));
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
        "INSERT INTO public.accounts (name) VALUES ('VRM Prod') RETURNING id"
      );
      accountA = accA.rows[0].id;
      const accB = await pool.query<{ id: string }>(
        "INSERT INTO public.accounts (name) VALUES ('Tenant B') RETURNING id"
      );
      accountB = accB.rows[0].id;

      const uA = await pool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('owner@vrm.local', 'scrypt$a$b') RETURNING id"
      );
      userA = uA.rows[0].id;
      const uB = await pool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('owner@b.local', 'scrypt$a$b') RETURNING id"
      );
      userB = uB.rows[0].id;

      await pool.query(
        `INSERT INTO public.profiles (user_id, account_id, account_role, full_name)
         VALUES ($1, $3, 'owner', 'Owner A'),
                ($2, $4, 'owner', 'Owner B')`,
        [userA, userB, accountA, accountB]
      );

      const wa = await pool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (
           account_id, user_id, phone_number_id, waba_id, access_token,
           display_name, status, is_default, is_active, connection_method
         ) VALUES ($1, $2, 'pn_vrm_prod', 'waba_vrm', 'enc_tok', 'VRM', 'connected', true, true, 'manual')
         RETURNING id`,
        [accountA, userA]
      );
      vrmConfigA = wa.rows[0].id;

      // Apply 0011 twice to verify idempotency
      for (let i = 0; i < 2; i++) {
        execFileSync(
          'psql',
          [
            dbUrl,
            '-v',
            'ON_ERROR_STOP=1',
            '-f',
            path.join(process.cwd(), 'db/migrations/0011_universal_messaging_providers.sql'),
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
      process.env.ENABLE_MOCK_QR_PROVIDER = origMockFlag;
    });

    it('preserves existing VRM connection with default provider_key = meta_cloud', async () => {
      const { rows } = await pool.query<{
        provider_key: string;
        connection_method: string;
        is_active: boolean;
      }>(
        `SELECT provider_key, connection_method, is_active FROM public.whatsapp_config WHERE id = $1`,
        [vrmConfigA]
      );
      expect(rows[0]).toEqual({
        provider_key: 'meta_cloud',
        connection_method: 'manual',
        is_active: true,
      });
    });

    it('enforces workspace RLS on provider_feature_flags and gates mock_qr', async () => {
      const {
        isProviderEnabledForWorkspace,
        listWorkspaceProviderFlags,
        setWorkspaceProviderFlag,
      } = await import('@/lib/messaging/registry');

      process.env.ENABLE_MOCK_QR_PROVIDER = 'false';
      expect(
        await isProviderEnabledForWorkspace({
          accountId: accountA,
          userId: userA,
          providerKey: 'meta_cloud',
        })
      ).toBe(true);
      expect(
        await isProviderEnabledForWorkspace({
          accountId: accountA,
          userId: userA,
          providerKey: 'mock_qr',
        })
      ).toBe(false);

      await expect(
        setWorkspaceProviderFlag({
          accountId: accountA,
          userId: userA,
          providerKey: 'mock_qr',
          isEnabled: true,
        })
      ).rejects.toThrow(/cannot be enabled/);

      // Workspace A can disable whatsapp_web_manual without affecting Workspace B
      await setWorkspaceProviderFlag({
        accountId: accountA,
        userId: userA,
        providerKey: 'whatsapp_web_manual',
        isEnabled: false,
      });
      expect(
        await isProviderEnabledForWorkspace({
          accountId: accountA,
          userId: userA,
          providerKey: 'whatsapp_web_manual',
        })
      ).toBe(false);
      expect(
        await isProviderEnabledForWorkspace({
          accountId: accountB,
          userId: userB,
          providerKey: 'whatsapp_web_manual',
        })
      ).toBe(true);

      const flagsA = await listWorkspaceProviderFlags({ accountId: accountA, userId: userA });
      const webA = flagsA.find((f) => f.provider_key === 'whatsapp_web_manual');
      expect(webA?.is_enabled).toBe(false);
      expect(webA?.source).toBe('workspace');
    });

    it('enforces composite tenant FKs on messaging_qr_sessions', async () => {
      await expect(
        pool.query(
          `INSERT INTO public.messaging_qr_sessions (
             account_id, user_id, provider_key, expires_at
           ) VALUES ($1, $2, 'mock_qr', now() + interval '5 minutes')`,
          [accountA, userB]
        )
      ).rejects.toThrow(/messaging_qr_sessions_account_user_fkey/);
    });
  }
);
