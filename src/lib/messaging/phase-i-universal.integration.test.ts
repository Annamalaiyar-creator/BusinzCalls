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
        resolve(typeof addr === 'object' && addr ? addr.port : 55441)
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
    if (minRole === 'owner' && mockAuth.role !== 'owner') {
      throw new Error('OWNER_FORBIDDEN');
    }
    return {
      accountId: mockAuth.accountId,
      userId: mockAuth.userId,
      role: mockAuth.role,
    };
  }),
  toErrorResponse: vi.fn((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    const status = msg === 'OWNER_FORBIDDEN' ? 403 : 500;
    return new Response(JSON.stringify({ error: msg }), { status });
  }),
}));

vi.mock('@/lib/auth/csrf', () => ({
  verifyCsrfOrigin: vi.fn(() => true),
}));

vi.mock('@/lib/ai/auto-reply', () => ({
  dispatchInboundToAiReply: vi.fn(async () => {}),
}));

describe.skipIf(!hasLocalPostgres())(
  'Phase I3–I5 Universal Provider, Mock QR & Unified Inbound Pipeline',
  () => {
    let pgDir: string;
    let port: number;
    let dbUrl: string;
    let appDbUrl: string;
    let pool: Pool;

    let accountId: string;
    let ownerId: string;
    let vrmConfigId: string;

    const origDatabaseUrl = process.env.DATABASE_URL;
    const origEncKey = process.env.WHATSAPP_ENCRYPTION_KEY;

    beforeAll(async () => {
      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-phasei-univ-'));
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

      const acc = await pool.query<{ id: string }>(
        "INSERT INTO public.accounts (name) VALUES ('Universal Biz') RETURNING id"
      );
      accountId = acc.rows[0].id;
      const u = await pool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('owner@univ.local', 'scrypt$a$b') RETURNING id"
      );
      ownerId = u.rows[0].id;
      await pool.query(
        `INSERT INTO public.profiles (user_id, account_id, account_role, full_name)
         VALUES ($1, $2, 'owner', 'Owner')`,
        [ownerId, accountId]
      );

      process.env.WHATSAPP_ENCRYPTION_KEY =
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const { encrypt } = await import('@/lib/whatsapp/encryption');
      const wa = await pool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (
           account_id, user_id, phone_number_id, waba_id, access_token,
           display_name, status, is_default, is_active, connection_method, provider_key
         ) VALUES ($1, $2, 'pn_vrm_safe', 'waba_vrm', $3, 'VRM Prod', 'connected', true, true, 'manual', 'meta_cloud')
         RETURNING id`,
        [accountId, ownerId, encrypt('EAA_vrm')]
      );
      vrmConfigId = wa.rows[0].id;

      process.env.DATABASE_URL = appDbUrl;
      const { closePool } = await import('@/lib/db/pool');
      await closePool();
    }, 60_000);

    afterAll(async () => {
      vi.unstubAllEnvs();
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
      mockAuth.accountId = accountId;
      mockAuth.userId = ownerId;
      mockAuth.role = 'owner';
      vi.unstubAllEnvs();
    });

    it('gates Mock QR in production, enforces Owner-only provider toggles, and pairs Mock QR in dev/test', async () => {
      const { PATCH: patchProvider } = await import('@/app/api/whatsapp/providers/route');
      const { POST: startQr, PATCH: completeQr } = await import(
        '@/app/api/whatsapp/providers/qr/route'
      );

      // Admin (non-owner) cannot toggle workspace provider flags
      mockAuth.role = 'admin';
      const adminToggle = await patchProvider(
        new Request('http://localhost/api/whatsapp/providers', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider_key: 'whatsapp_web_manual', is_enabled: false }),
        })
      );
      expect(adminToggle.status).toBe(403);

      // Production env blocks mock_qr even for owner
      mockAuth.role = 'owner';
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('ENABLE_MOCK_QR_PROVIDER', 'true');
      const prodQr = await startQr(
        new Request('http://localhost/api/whatsapp/providers/qr', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider_key: 'mock_qr' }),
        })
      );
      expect(prodQr.status).toBe(403);

      // Dev/test env with ENABLE_MOCK_QR_PROVIDER=true + owner flag enabled -> QR works
      vi.stubEnv('NODE_ENV', 'test');
      vi.stubEnv('ENABLE_MOCK_QR_PROVIDER', 'true');
      const enableMock = await patchProvider(
        new Request('http://localhost/api/whatsapp/providers', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider_key: 'mock_qr', is_enabled: true }),
        })
      );
      expect(enableMock.status).toBe(200);

      const qrRes = await startQr(
        new Request('http://localhost/api/whatsapp/providers/qr', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider_key: 'mock_qr' }),
        })
      );
      expect(qrRes.status).toBe(201);
      const qrData = (await qrRes.json()) as { sessionId: string; qrPayload: string };
      expect(qrData.qrPayload).toContain('businzcalls-mock-qr://');

      const simRes = await completeQr(
        new Request('http://localhost/api/whatsapp/providers/qr', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: qrData.sessionId,
            action: 'simulate_scan',
            phoneNumber: '+91 98888 77777',
            displayName: 'Mock QR Line',
          }),
        })
      );
      expect(simRes.status).toBe(200);
      const simData = (await simRes.json()) as { id: string };

      // Verify VRM connection untouched
      const { rows: vrmRows } = await pool.query<{ is_active: boolean; provider_key: string }>(
        `SELECT is_active, provider_key FROM public.whatsapp_config WHERE id = $1`,
        [vrmConfigId]
      );
      expect(vrmRows[0]).toEqual({ is_active: true, provider_key: 'meta_cloud' });

      // Test normalized inbound ingestion + deduplication for Mock QR connection
      const { processNormalizedInboundEvents } = await import(
        '@/lib/messaging/inbound-pipeline'
      );
      const inboundEvent = {
        kind: 'message' as const,
        providerKey: 'mock_qr',
        accountId,
        whatsappConfigId: simData.id,
        externalConnectionId: simData.id,
        externalMessageId: 'mockqr_in_unique_1',
        fromPhone: '+919777766666',
        contactName: 'Priya',
        timestampIso: new Date().toISOString(),
        contentType: 'text' as const,
        textBody: 'Hello via QR',
      };

      const s1 = await processNormalizedInboundEvents([inboundEvent]);
      expect(s1.processedMessages).toBe(1);
      expect(s1.dedupedMessages).toBe(0);

      // Duplicate delivery of same externalMessageId is deduplicated
      const s2 = await processNormalizedInboundEvents([inboundEvent]);
      expect(s2.processedMessages).toBe(0);
      expect(s2.dedupedMessages).toBe(1);

      // Disabling mock_qr blocks loadAccountMetaCredentials for mock_qr without affecting VRM meta_cloud
      const disableMock = await patchProvider(
        new Request('http://localhost/api/whatsapp/providers', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider_key: 'mock_qr', is_enabled: false }),
        })
      );
      expect(disableMock.status).toBe(200);

      const { loadAccountMetaCredentials } = await import('@/lib/flows/meta-send');
      await expect(
        loadAccountMetaCredentials(accountId, simData.id)
      ).rejects.toThrow(/disabled for this workspace/);

      const vrmCreds = await loadAccountMetaCredentials(accountId, vrmConfigId);
      expect(vrmCreds.providerKey).toBe('meta_cloud');

      // Universal provider webhook blocks mock_qr in production
      const { POST: providerWebhookPost } = await import(
        '@/app/api/whatsapp/providers/[provider]/webhook/route'
      );
      vi.stubEnv('NODE_ENV', 'production');
      const prodWh = await providerWebhookPost(
        new Request('http://localhost/api/whatsapp/providers/mock_qr/webhook', {
          method: 'POST',
          body: '{}',
        }),
        { params: Promise.resolve({ provider: 'mock_qr' }) }
      );
      expect(prodWh.status).toBe(403);
    });
  }
);
