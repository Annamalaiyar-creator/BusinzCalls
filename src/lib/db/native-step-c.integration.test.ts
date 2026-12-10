import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';

const { storageDir } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeFs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require('node:path') as typeof import('node:path');
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'bc-storage-stepc-'));
  process.env.STORAGE_ROOT = dir;
  return { storageDir: dir };
});

const cookieState = { value: '' };
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'bc_session' && cookieState.value
        ? { value: cookieState.value }
        : undefined,
  }),
}));

import { runNativeMigrations } from './migrate';
import { closePool, query, withTenantTransaction } from './pool';
import { hashPassword } from '../auth/password';
import {
  createNativeSession,
  getActiveNativeSession,
  revokeNativeSession,
} from '../auth/session';
import { getRealtimeBroker, type NativeRealtimeEvent } from '../realtime/broker';
import { GET as getRealtimeEvents } from '../../app/api/realtime/events/route';
import { GET as getMe } from '../../app/api/native-auth/me/route';
import { GET as getStorageFile } from '../../app/api/native-storage/[id]/route';
import { POST as postStorageUpload } from '../../app/api/native-storage/upload/route';
import { writeTenantFile } from '../storage/native-storage';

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
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 55434));
    });
    srv.on('error', reject);
  });
}

describe.skipIf(!hasLocalPostgres())('Native PostgreSQL Step C Realtime & Security', () => {
  let pgDir: string;
  let port: number;
  let adminUrl: string;
  let appUrl: string;

  const prevDbUrl = process.env.DATABASE_URL;
  const prevSecret = process.env.AUTH_SESSION_SECRET;
  const prevSupaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevSupaAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  let accA: string;
  let accB: string;
  let userA: string;
  let userB: string;
  let viewerA: string;
  let sessACookie: string;
  let sessBCookie: string;
  let sessViewerCookie: string;

  beforeAll(async () => {
    pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-pg-stepc-'));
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
    expect(res.applied).toContain('0003_native_realtime_notify.sql');

    const migPool = new Pool({ connectionString: adminUrl });
    await migPool.query(
      'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO businzcalls_app; GRANT USAGE ON SCHEMA public TO businzcalls_app; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO businzcalls_app; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO businzcalls_app;'
    );
    await migPool.end();

    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    process.env.DATABASE_URL = appUrl;
    process.env.AUTH_SESSION_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    const pw = await hashPassword('StepCPass123!');
    const signupA = (
      await query<{ user_id: string; account_id: string }>(
        `SELECT * FROM public.create_workspace_signup($1, $2, 'Owner A', 'StepC Alpha')`,
        ['owner-a@example.com', pw]
      )
    ).rows[0];
    const signupB = (
      await query<{ user_id: string; account_id: string }>(
        `SELECT * FROM public.create_workspace_signup($1, $2, 'Owner B', 'StepC Beta')`,
        ['owner-b@example.com', pw]
      )
    ).rows[0];
    accA = signupA.account_id;
    accB = signupB.account_id;
    userA = signupA.user_id;
    userB = signupB.user_id;

    const superConn = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/businzcalls`,
    });
    viewerA = (
      await superConn.query<{ id: string }>(
        'INSERT INTO public.users (email, password_hash) VALUES ($1, $2) RETURNING id',
        ['viewer-a@example.com', pw]
      )
    ).rows[0].id;
    await superConn.query(
      "INSERT INTO public.profiles (user_id, account_id, account_role, full_name) VALUES ($1, $2, 'viewer', 'Viewer A')",
      [viewerA, accA]
    );
    await superConn.end();

    sessACookie = (await createNativeSession({ userId: userA, accountId: accA })).cookieValue;
    sessBCookie = (await createNativeSession({ userId: userB, accountId: accB })).cookieValue;
    sessViewerCookie = (await createNativeSession({ userId: viewerA, accountId: accA })).cookieValue;
  }, 30_000);

  afterAll(async () => {
    await getRealtimeBroker().stopListener();
    await closePool();
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevSecret === undefined) delete process.env.AUTH_SESSION_SECRET;
    else process.env.AUTH_SESSION_SECRET = prevSecret;
    if (prevSupaUrl !== undefined) process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupaUrl;
    if (prevSupaAnon !== undefined) process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevSupaAnon;

    if (pgDir) {
      try {
        execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], {
          stdio: 'ignore',
        });
      } catch {}
      fs.rmSync(pgDir, { recursive: true, force: true });
    }
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('delivers PostgreSQL LISTEN/NOTIFY realtime events strictly to the owning tenant and supports missed-event replay', async () => {
    const broker = getRealtimeBroker();
    const eventsA: NativeRealtimeEvent[] = [];
    const eventsB: NativeRealtimeEvent[] = [];

    const subA = broker.subscribe(accA, (e) => eventsA.push(e));
    const subB = broker.subscribe(accB, (e) => eventsB.push(e));
    expect(subA.ok && subB.ok).toBe(true);

    await new Promise((r) => setTimeout(r, 150));

    await withTenantTransaction({ accountId: accA, userId: userA }, async (c) => {
      const contactRes = await c.query<{ id: string }>(
        "INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES ($1, $2, '+15559990001', 'RT Lead') RETURNING id",
        [accA, userA]
      );
      const convRes = await c.query<{ id: string }>(
        'INSERT INTO public.conversations (account_id, user_id, contact_id) VALUES ($1, $2, $3) RETURNING id',
        [accA, userA, contactRes.rows[0].id]
      );
      await c.query(
        `INSERT INTO public.messages (conversation_id, sender_type, content_type, content_text, message_id, status)
         VALUES ($1, 'customer', 'text', 'Realtime hello', 'wamid.rt-1', 'delivered')`,
        [convRes.rows[0].id]
      );
      await c.query(
        `INSERT INTO public.member_presence (user_id, account_id, status, last_seen_at)
         VALUES ($1, $2, 'online', now())`,
        [userA, accA]
      );
    });

    await new Promise((r) => setTimeout(r, 200));

    expect(eventsA.some((e) => e.table === 'conversations' && e.op === 'INSERT')).toBe(true);
    expect(eventsA.some((e) => e.table === 'messages' && e.op === 'INSERT')).toBe(true);
    expect(eventsA.some((e) => e.table === 'member_presence' && e.op === 'INSERT')).toBe(true);
    expect(eventsB).toHaveLength(0);

    const replayed: NativeRealtimeEvent[] = [];
    const subReplay = broker.subscribe(accA, (e) => replayed.push(e), 0);
    expect(replayed.length).toBeGreaterThanOrEqual(3);

    if (subA.ok) subA.unsubscribe();
    if (subB.ok) subB.unsubscribe();
    if (subReplay.ok) subReplay.unsubscribe();
  });

  it('rejects unauthenticated, expired, and revoked sessions across auth and realtime endpoints', async () => {
    cookieState.value = '';
    expect((await getMe()).status).toBe(401);
    expect((await getRealtimeEvents(new Request('http://localhost/api/realtime/events'))).status).toBe(401);

    cookieState.value = sessACookie;
    const meOk = await getMe();
    expect(meOk.status).toBe(200);
    const meBody = (await meOk.json()) as { accountId: string; role: string };
    expect(meBody.accountId).toBe(accA);
    expect(meBody.role).toBe('owner');

    const tempSess = await createNativeSession({ userId: userA, accountId: accA });
    expect((await getActiveNativeSession(tempSess.cookieValue))?.userId).toBe(userA);
    await revokeNativeSession(tempSess.sessionId, userA);
    expect(await getActiveNativeSession(tempSess.cookieValue)).toBeNull();

    const expSess = await createNativeSession({ userId: userA, accountId: accA });
    await withTenantTransaction({ accountId: accA, userId: userA }, (c) =>
      c.query(
        "UPDATE public.user_sessions SET expires_at = now() - interval '1 minute' WHERE id = $1",
        [expSess.sessionId]
      )
    );
    expect(await getActiveNativeSession(expSess.cookieValue)).toBeNull();
  });

  it('enforces cross-tenant file isolation, CSRF origin check, and role escalation guards', async () => {
    const saved = await writeTenantFile({
      accountId: accA,
      bucket: 'chat-media',
      originalName: 'secret-a.txt',
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode('tenant-a-confidential'),
    });
    const fileRow = await withTenantTransaction({ accountId: accA, userId: userA }, (c) =>
      c.query<{ id: string }>(
        `INSERT INTO public.stored_files (account_id, bucket, storage_key, original_name, mime_type, size_bytes)
         VALUES ($1, 'chat-media', $2, 'secret-a.txt', 'text/plain', $3)
         RETURNING id`,
        [accA, saved.storageKey, saved.sizeBytes]
      )
    );
    const fileId = fileRow.rows[0].id;

    // Unauthenticated download -> 401
    cookieState.value = '';
    const unauthFile = await getStorageFile(
      new Request(`http://localhost/api/native-storage/${fileId}`),
      { params: Promise.resolve({ id: fileId }) }
    );
    expect(unauthFile.status).toBe(401);

    // Cross-tenant download (Tenant B trying to read Tenant A's file) -> 404
    cookieState.value = sessBCookie;
    const crossTenantFile = await getStorageFile(
      new Request(`http://localhost/api/native-storage/${fileId}`),
      { params: Promise.resolve({ id: fileId }) }
    );
    expect(crossTenantFile.status).toBe(404);

    // Same-tenant download -> 200
    cookieState.value = sessACookie;
    const okFile = await getStorageFile(
      new Request(`http://localhost/api/native-storage/${fileId}`),
      { params: Promise.resolve({ id: fileId }) }
    );
    expect(okFile.status).toBe(200);
    expect(await okFile.text()).toBe('tenant-a-confidential');

    // Invalid UUID -> 400
    const badId = await getStorageFile(
      new Request('http://localhost/api/native-storage/not-a-uuid'),
      { params: Promise.resolve({ id: 'not-a-uuid' }) }
    );
    expect(badId.status).toBe(400);

    // CSRF mismatch on upload -> 403
    const csrfRes = await postStorageUpload(
      new Request('http://localhost/api/native-storage/upload', {
        method: 'POST',
        headers: { origin: 'https://evil.example' },
      })
    );
    expect(csrfRes.status).toBe(403);

    // Viewer cannot upload chat-media -> 403
    cookieState.value = sessViewerCookie;
    const form = new FormData();
    form.set('bucket', 'chat-media');
    form.set('file', new File(['hi'], 'hi.txt', { type: 'text/plain' }));
    const viewerUpload = await postStorageUpload(
      new Request('http://localhost/api/native-storage/upload', {
        method: 'POST',
        body: form,
      })
    );
    expect(viewerUpload.status).toBe(403);
  });
});
