import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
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
        resolve(typeof addr === 'object' && addr ? addr.port : 55439)
      );
    });
    srv.on('error', reject);
  });
}

function signMetaRequest(payload: Record<string, unknown>, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${sig}.${encoded}`;
}

const mockAuthState = {
  accountId: '',
  userId: '',
  role: 'admin' as const,
};

vi.mock('@/lib/auth/account', () => ({
  requireRole: vi.fn(async () => ({
    accountId: mockAuthState.accountId,
    userId: mockAuthState.userId,
    role: mockAuthState.role,
  })),
  toErrorResponse: vi.fn((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    return new Response(JSON.stringify({ error: msg }), { status: 500 });
  }),
}));

vi.mock('@/lib/auth/csrf', () => ({
  verifyCsrfOrigin: vi.fn(() => true),
}));

describe.skipIf(!hasLocalPostgres())(
  'Phase H Final Connection Safety & Isolation',
  () => {
    let pgDir: string;
    let port: number;
    let dbUrl: string;
    let appDbUrl: string;
    let pool: Pool;
    let appPool: Pool;

    let accountA: string;
    let accountB: string;
    let userA1: string;
    let userA2: string;
    let userB1: string;
    let manualConfigA: string;
    let coexistConfigA: string;
    let otherMetaConfigA: string;

    const origDatabaseUrl = process.env.DATABASE_URL;
    const origAppId = process.env.META_APP_ID;
    const origAppSecret = process.env.META_APP_SECRET;
    const origEncKey = process.env.WHATSAPP_ENCRYPTION_KEY;
    const origFetch = globalThis.fetch;

    beforeAll(async () => {
      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-phaseh-pg-'));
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
      // Simulate existing production grants for businzcalls_app prior to 0010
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
          path.join(process.cwd(), 'db/migrations', '0010_whatsapp_embedded_signup_coexistence.sql'),
        ],
        { stdio: 'ignore' }
      );

      appPool = new Pool({ connectionString: appDbUrl });

      const accA = await pool.query<{ id: string }>(
        "INSERT INTO public.accounts (name) VALUES ('Workspace A') RETURNING id"
      );
      accountA = accA.rows[0].id;
      const accB = await pool.query<{ id: string }>(
        "INSERT INTO public.accounts (name) VALUES ('Workspace B') RETURNING id"
      );
      accountB = accB.rows[0].id;

      const uA1 = await pool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('a1@test.local', 'scrypt$a$b') RETURNING id"
      );
      userA1 = uA1.rows[0].id;
      const uA2 = await pool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('a2@test.local', 'scrypt$a$b') RETURNING id"
      );
      userA2 = uA2.rows[0].id;
      const uB1 = await pool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('b1@test.local', 'scrypt$a$b') RETURNING id"
      );
      userB1 = uB1.rows[0].id;

      await pool.query(
        `INSERT INTO public.profiles (user_id, account_id, account_role, full_name)
         VALUES ($1, $4, 'owner', 'Admin A1'),
                ($2, $4, 'admin', 'Admin A2'),
                ($3, $5, 'owner', 'Admin B1')`,
        [userA1, userA2, userB1, accountA, accountB]
      );

      const { encrypt } = await import('@/lib/whatsapp/encryption');
      process.env.WHATSAPP_ENCRYPTION_KEY =
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const encTok = encrypt('EAA_test_token');

      const cManual = await pool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (
           account_id, user_id, phone_number_id, waba_id, access_token,
           display_name, display_phone_number, status, is_default, is_active,
           connection_method, connection_state, meta_user_id
         ) VALUES ($1, $2, 'pn_manual_prod', 'waba_manual', $3, 'VRM Prod', '+91 90000 00001', 'connected', true, true, 'manual', 'connected', NULL)
         RETURNING id`,
        [accountA, userA1, encTok]
      );
      manualConfigA = cManual.rows[0].id;

      const cCoexist = await pool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (
           account_id, user_id, phone_number_id, waba_id, access_token,
           display_name, display_phone_number, status, is_default, is_active,
           connection_method, connection_state, is_coexistence, meta_user_id
         ) VALUES ($1, $2, 'pn_coexist_1', 'waba_coexist_1', $3, 'Coexist 1', '+91 90000 00002', 'connected', false, true, 'coexistence', 'connected', true, 'meta_user_111')
         RETURNING id`,
        [accountA, userA1, encTok]
      );
      coexistConfigA = cCoexist.rows[0].id;

      const cOtherMeta = await pool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (
           account_id, user_id, phone_number_id, waba_id, access_token,
           display_name, display_phone_number, status, is_default, is_active,
           connection_method, connection_state, meta_user_id
         ) VALUES ($1, $2, 'pn_other_meta', 'waba_other', $3, 'Other Meta', '+91 90000 00003', 'connected', false, true, 'embedded_signup', 'connected', 'meta_user_999')
         RETURNING id`,
        [accountA, userA1, encTok]
      );
      otherMetaConfigA = cOtherMeta.rows[0].id;

      process.env.DATABASE_URL = appDbUrl;
      process.env.META_APP_ID = '1713593973817679';
      process.env.META_APP_SECRET = 'test_app_secret_xyz';

      const { closePool } = await import('@/lib/db/pool');
      await closePool();
    }, 60_000);

    afterAll(async () => {
      const { closePool } = await import('@/lib/db/pool');
      await closePool().catch(() => {});
      await appPool?.end().catch(() => {});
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
      process.env.META_APP_ID = origAppId;
      process.env.META_APP_SECRET = origAppSecret;
      process.env.WHATSAPP_ENCRYPTION_KEY = origEncKey;
      globalThis.fetch = origFetch;
    });

    beforeEach(() => {
      mockAuthState.accountId = accountA;
      mockAuthState.userId = userA1;
      globalThis.fetch = origFetch;
    });

    it('enforces composite tenant FKs on whatsapp_onboarding_sessions', async () => {
      await expect(
        pool.query(
          `INSERT INTO public.whatsapp_onboarding_sessions (
             account_id, user_id, mode, state_nonce, expires_at
           ) VALUES ($1, $2, 'embedded_signup', 'nonce_cross_user', now() + interval '10 minutes')`,
          [accountA, userB1]
        )
      ).rejects.toThrow(/whatsapp_onboarding_sessions_account_user_fkey/);

      const { rows: bCfg } = await pool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (
           account_id, user_id, phone_number_id, access_token, status, is_active
         ) VALUES ($1, $2, 'pn_b_only', 'tok', 'connected', true)
         RETURNING id`,
        [accountB, userB1]
      );

      await expect(
        pool.query(
          `INSERT INTO public.whatsapp_onboarding_sessions (
             account_id, user_id, mode, state_nonce, whatsapp_config_id, expires_at
           ) VALUES ($1, $2, 'embedded_signup', 'nonce_cross_cfg', $3, now() + interval '10 minutes')`,
          [accountA, userA1, bCfg[0].id]
        )
      ).rejects.toThrow(/whatsapp_onboarding_sessions_account_wa_config_fkey/);
    });

    it('restricts direct access to meta_data_deletion_requests and records pending status', async () => {
      await expect(
        appPool.query(`SELECT * FROM public.meta_data_deletion_requests`)
      ).rejects.toThrow(/permission denied/);

      const { POST } = await import('@/app/api/meta/data-deletion/route');
      const signed = signMetaRequest({ user_id: 'meta_user_del_1' }, 'test_app_secret_xyz');
      const req = new Request('http://localhost/api/meta/data-deletion', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ signed_request: signed }),
      });

      const res = await POST(req);
      expect(res.status).toBe(200);
      const data = (await res.json()) as { confirmation_code: string; url: string };
      expect(data.confirmation_code).toMatch(/^del_/);

      const { rows } = await appPool.query<{
        confirmation_code: string;
        status: string;
        completed_at: string | null;
      }>(`SELECT * FROM public.get_meta_data_deletion_status($1)`, [data.confirmation_code]);

      expect(rows[0]).toBeTruthy();
      expect(rows[0].status).toBe('completed');
      expect(rows[0].completed_at).toBeTruthy();
      expect('meta_user_id' in rows[0]).toBe(false);
    });

    it('disables only connections matching deauthorized Meta user while preserving manual & other connections', async () => {
      const { POST } = await import('@/app/api/meta/deauthorize/route');
      const signed = signMetaRequest({ user_id: 'meta_user_111' }, 'test_app_secret_xyz');
      const req = new Request('http://localhost/api/meta/deauthorize', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ signed_request: signed }),
      });

      const res = await POST(req);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; disabled_connections: number };
      expect(body.disabled_connections).toBe(1);

      const { rows } = await pool.query<{
        id: string;
        is_active: boolean;
        connection_state: string;
      }>(
        `SELECT id, is_active, connection_state FROM public.whatsapp_config WHERE id = ANY($1::uuid[])`,
        [[manualConfigA, coexistConfigA, otherMetaConfigA]]
      );
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      expect(byId[coexistConfigA].is_active).toBe(false);
      expect(byId[coexistConfigA].connection_state).toBe('disconnected');
      expect(byId[manualConfigA].is_active).toBe(true);
      expect(byId[manualConfigA].connection_state).toBe('connected');
      expect(byId[otherMetaConfigA].is_active).toBe(true);
      expect(byId[otherMetaConfigA].connection_state).toBe('connected');

      // Re-enable coexistConfigA for subsequent tests
      await pool.query(
        `UPDATE public.whatsapp_config SET is_active = true, status = 'connected', connection_state = 'connected' WHERE id = $1`,
        [coexistConfigA]
      );
    });

    it('binds onboarding sessions to initiating user and rejects cancelled/mismatched sessions', async () => {
      const { POST: startPost } = await import('@/app/api/whatsapp/onboarding/start/route');
      const { POST: eventPost } = await import('@/app/api/whatsapp/onboarding/event/route');
      const { POST: completePost } = await import('@/app/api/whatsapp/onboarding/complete/route');

      const startRes = await startPost(
        new Request('http://localhost/api/whatsapp/onboarding/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'embedded_signup' }),
        })
      );
      expect(startRes.status).toBe(201);
      const { sessionId } = (await startRes.json()) as { sessionId: string };

      // Another admin in same workspace cannot hijack session
      mockAuthState.userId = userA2;
      const hijackRes = await eventPost(
        new Request('http://localhost/api/whatsapp/onboarding/event', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, event: 'FINISH', wabaId: 'w1', phoneNumberId: 'p1' }),
        })
      );
      expect(hijackRes.status).toBe(404);

      // Initiating user cancels session -> subsequent complete must be rejected
      mockAuthState.userId = userA1;
      const cancelRes = await eventPost(
        new Request('http://localhost/api/whatsapp/onboarding/event', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, event: 'CANCEL' }),
        })
      );
      expect(cancelRes.status).toBe(200);

      const compCancelled = await completePost(
        new Request('http://localhost/api/whatsapp/onboarding/complete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, code: 'oauth_code_1' }),
        })
      );
      expect(compCancelled.status).toBe(409);
    });

    it('requires explicit phone selection on multi-number WABA and blocks silent overwrites before external subscription', async () => {
      const { POST: startPost } = await import('@/app/api/whatsapp/onboarding/start/route');
      const { POST: completePost } = await import('@/app/api/whatsapp/onboarding/complete/route');

      let subscribedCalls = 0;
      const mockMetaFetch = (phoneNumbers: Array<{ id: string; display_phone_number: string; verified_name: string }>) =>
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('/oauth/access_token')) {
            return new Response(
              JSON.stringify({ access_token: 'EAA_new_tok', token_type: 'bearer', expires_in: 5184000 }),
              { status: 200 }
            );
          }
          if (url.includes('/debug_token')) {
            return new Response(
              JSON.stringify({
                data: {
                  is_valid: true,
                  app_id: '1713593973817679',
                  user_id: 'meta_u_222',
                  scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
                  granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['waba_multi'] }],
                },
              }),
              { status: 200 }
            );
          }
          if (url.includes('/phone_numbers')) {
            return new Response(JSON.stringify({ data: phoneNumbers }), { status: 200 });
          }
          if (url.includes('/subscribed_apps')) {
            subscribedCalls++;
            return new Response(JSON.stringify({ success: true }), { status: 200 });
          }
          return new Response(
            JSON.stringify({ id: 'pn_new_1', display_phone_number: '+91 90000 00099', verified_name: 'New Biz', quality_rating: 'GREEN' }),
            { status: 200 }
          );
        }) as typeof fetch;

      // 1. Multiple phone numbers without explicit selection -> 400
      const s1 = await (
        await startPost(
          new Request('http://localhost/api/whatsapp/onboarding/start', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'coexistence' }),
          })
        )
      ).json();
      globalThis.fetch = mockMetaFetch([
        { id: 'pn_a', display_phone_number: '+91 1', verified_name: 'A' },
        { id: 'pn_b', display_phone_number: '+91 2', verified_name: 'B' },
      ]);
      const r1 = await completePost(
        new Request('http://localhost/api/whatsapp/onboarding/complete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: s1.sessionId, code: 'code_multi_1', wabaId: 'waba_multi' }),
        })
      );
      expect(r1.status).toBe(400);
      expect(subscribedCalls).toBe(0);

      // 2. Adding a new connection with existing phone_number_id -> 409 BEFORE /subscribed_apps
      const s2 = await (
        await startPost(
          new Request('http://localhost/api/whatsapp/onboarding/start', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'coexistence' }),
          })
        )
      ).json();
      globalThis.fetch = mockMetaFetch([
        { id: 'pn_manual_prod', display_phone_number: '+91 90000 00001', verified_name: 'VRM Prod' },
      ]);
      const r2 = await completePost(
        new Request('http://localhost/api/whatsapp/onboarding/complete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: s2.sessionId,
            code: 'code_dup_2',
            wabaId: 'waba_multi',
            phoneNumberId: 'pn_manual_prod',
          }),
        })
      );
      expect(r2.status).toBe(409);
      expect(subscribedCalls).toBe(0);

      // 3. Reconnecting coexistConfigA with wrong phoneNumberId -> 409 BEFORE /subscribed_apps
      const s3 = await (
        await startPost(
          new Request('http://localhost/api/whatsapp/onboarding/start', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'coexistence', reconnect_config_id: coexistConfigA }),
          })
        )
      ).json();
      globalThis.fetch = mockMetaFetch([
        { id: 'pn_other_meta', display_phone_number: '+91 90000 00003', verified_name: 'Other' },
      ]);
      const r3 = await completePost(
        new Request('http://localhost/api/whatsapp/onboarding/complete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: s3.sessionId,
            code: 'code_mismatch_3',
            wabaId: 'waba_multi',
            phoneNumberId: 'pn_other_meta',
          }),
        })
      );
      if (r3.status !== 409) {
        throw new Error(`r3 unexpected status ${r3.status}: ${await r3.text()}`);
      }
      expect(r3.status).toBe(409);
      expect(subscribedCalls).toBe(0);
    });

    it('requires /register for new Cloud API numbers, skips /register for Coexistence, and blocks partial connections from sending', async () => {
      const { POST: startPost } = await import('@/app/api/whatsapp/onboarding/start/route');
      const { POST: completePost } = await import('@/app/api/whatsapp/onboarding/complete/route');
      const { resolveConnectionForSend } = await import('@/lib/whatsapp/connections');

      let registerCalls = 0;
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/oauth/access_token')) {
          return new Response(
            JSON.stringify({ access_token: 'EAA_cloud_tok', token_type: 'bearer', expires_in: 5184000 }),
            { status: 200 }
          );
        }
        if (url.includes('/debug_token')) {
          return new Response(
            JSON.stringify({
              data: {
                is_valid: true,
                app_id: '1713593973817679',
                user_id: 'meta_u_333',
                scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
                granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['waba_cloud'] }],
              },
            }),
            { status: 200 }
          );
        }
        if (url.includes('/phone_numbers')) {
          return new Response(
            JSON.stringify({ data: [{ id: 'pn_cloud_new', display_phone_number: '+91 90000 00088', verified_name: 'Cloud New' }] }),
            { status: 200 }
          );
        }
        if (url.includes('/subscribed_apps')) {
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        if (url.includes('/register')) {
          registerCalls++;
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ id: 'pn_cloud_new', display_phone_number: '+91 90000 00088', verified_name: 'Cloud New', quality_rating: 'GREEN' }),
          { status: 200 }
        );
      }) as typeof fetch;

      // 1. New Cloud API number without PIN -> action_required, is_active = false, blocked from sending
      const sNoPin = await (
        await startPost(
          new Request('http://localhost/api/whatsapp/onboarding/start', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'embedded_signup' }),
          })
        )
      ).json();

      const rNoPin = await completePost(
        new Request('http://localhost/api/whatsapp/onboarding/complete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: sNoPin.sessionId,
            code: 'code_nopin_1',
            wabaId: 'waba_cloud',
            phoneNumberId: 'pn_cloud_new',
          }),
        })
      );
      if (rNoPin.status !== 201) {
        throw new Error(`rNoPin unexpected status ${rNoPin.status}: ${await rNoPin.text()}`);
      }
      expect(rNoPin.status).toBe(201);
      const dNoPin = (await rNoPin.json()) as { id: string; connection_state: string };
      expect(dNoPin.connection_state).toBe('action_required');
      expect(registerCalls).toBe(0);

      await expect(
        resolveConnectionForSend({
          accountId: accountA,
          requestedConfigId: dNoPin.id,
          userId: userA1,
          role: 'owner',
        })
      ).rejects.toThrow(/disabled|not ready/i);

      // 2. Recover via new session + reconnect_config_id + 6-digit PIN -> /register called, becomes connected
      const sRecover = await (
        await startPost(
          new Request('http://localhost/api/whatsapp/onboarding/start', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'embedded_signup', reconnect_config_id: dNoPin.id }),
          })
        )
      ).json();

      const rRecover = await completePost(
        new Request('http://localhost/api/whatsapp/onboarding/complete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: sRecover.sessionId,
            code: 'code_recover_2',
            wabaId: 'waba_cloud',
            phoneNumberId: 'pn_cloud_new',
            pin: '123456',
          }),
        })
      );
      expect(rRecover.status).toBe(201);
      const dRecover = (await rRecover.json()) as { id: string; connection_state: string };
      expect(dRecover.id).toBe(dNoPin.id);
      expect(dRecover.connection_state).toBe('connected');
      expect(registerCalls).toBe(1);

      const resolved = await resolveConnectionForSend({
        accountId: accountA,
        requestedConfigId: dNoPin.id,
        userId: userA1,
        role: 'owner',
      });
      expect(resolved.id).toBe(dNoPin.id);
    });
  }
);
