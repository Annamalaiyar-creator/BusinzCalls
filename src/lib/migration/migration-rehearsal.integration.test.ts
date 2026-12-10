import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';

const { storageDir, legacyStorageDir } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeFs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require('node:path') as typeof import('node:path');
  const target = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'bc-reh-storage-'));
  const legacy = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'bc-reh-legacy-'));
  process.env.STORAGE_ROOT = target;
  return { storageDir: target, legacyStorageDir: legacy };
});

import {
  activateAdminAccount,
  decryptWithHexKey,
  encryptWithHexKey,
  migrateDatabaseAndAuth,
  migrateStorageAndUrls,
  verifyAdminLogin,
} from './migrator';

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
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 55436));
    });
    srv.on('error', reject);
  });
}

const OLD_KEY = '1111111111111111111111111111111111111111111111111111111111111111';
const NEW_KEY = '2222222222222222222222222222222222222222222222222222222222222222';

describe.skipIf(!hasLocalPostgres())('Step D Full Migration Rehearsal', () => {
  let pgDir: string;
  let port: number;
  let sourceUrl: string;
  let targetUrl: string;

  beforeAll(async () => {
    pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-reh-pg-'));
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
    await basePool.query('CREATE DATABASE legacy_supabase;');
    await basePool.query('CREATE DATABASE businzcalls;');
    await basePool.query(
      "CREATE ROLE businzcalls_migrator LOGIN PASSWORD 'mig_reh_pw' NOSUPERUSER NOBYPASSRLS;"
    );
    await basePool.query(
      "CREATE ROLE businzcalls_app LOGIN PASSWORD 'app_reh_pw' NOSUPERUSER NOBYPASSRLS;"
    );
    await basePool.query(
      "CREATE ROLE businzcalls_admin LOGIN PASSWORD 'adm_reh_pw' NOSUPERUSER NOBYPASSRLS;"
    );
    await basePool.query(
      "CREATE ROLE businzcalls_auth LOGIN PASSWORD 'auth_reh_pw' NOSUPERUSER NOBYPASSRLS;"
    );
    await basePool.query(
      "CREATE ROLE businzcalls_worker LOGIN PASSWORD 'wrk_reh_pw' NOSUPERUSER NOBYPASSRLS;"
    );
    await basePool.query(
      "CREATE ROLE businzcalls_webhook LOGIN PASSWORD 'whk_reh_pw' NOSUPERUSER NOBYPASSRLS;"
    );
    await basePool.end();

    sourceUrl = `postgresql://postgres@127.0.0.1:${port}/legacy_supabase`;
    targetUrl = `postgresql://postgres@127.0.0.1:${port}/businzcalls`;

    const srcPool = new Pool({ connectionString: sourceUrl });
    await srcPool.query(`
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE SCHEMA IF NOT EXISTS storage;
      CREATE TABLE auth.users (
        id UUID PRIMARY KEY,
        email TEXT NOT NULL,
        encrypted_password TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE storage.objects (
        id UUID PRIMARY KEY,
        bucket_id TEXT NOT NULL,
        name TEXT NOT NULL,
        metadata JSONB
      );
      CREATE TABLE public.accounts (
        id UUID PRIMARY KEY,
        name TEXT NOT NULL,
        owner_user_id UUID,
        default_currency TEXT NOT NULL DEFAULT 'USD',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE public.profiles (
        id UUID PRIMARY KEY,
        user_id UUID NOT NULL,
        account_id UUID NOT NULL,
        account_role TEXT NOT NULL,
        full_name TEXT,
        avatar_url TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE public.contacts (
        id UUID PRIMARY KEY,
        account_id UUID NOT NULL,
        user_id UUID,
        phone TEXT NOT NULL,
        name TEXT,
        avatar_url TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE public.whatsapp_config (
        id UUID PRIMARY KEY,
        account_id UUID NOT NULL,
        user_id UUID,
        phone_number_id TEXT NOT NULL,
        access_token TEXT NOT NULL,
        verify_token TEXT,
        status TEXT NOT NULL DEFAULT 'connected',
        messaging_automation_enabled BOOLEAN NOT NULL DEFAULT true,
        voice_calling_enabled BOOLEAN NOT NULL DEFAULT true,
        dry_run_mode BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE public.conversations (
        id UUID PRIMARY KEY,
        account_id UUID NOT NULL,
        user_id UUID,
        contact_id UUID NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE public.messages (
        id UUID PRIMARY KEY,
        conversation_id UUID NOT NULL,
        sender_type TEXT NOT NULL,
        content_type TEXT NOT NULL,
        content_text TEXT,
        media_url TEXT,
        message_id TEXT,
        status TEXT NOT NULL DEFAULT 'delivered',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE public.ai_configs (
        id UUID PRIMARY KEY,
        account_id UUID NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        api_key TEXT NOT NULL,
        embeddings_api_key TEXT,
        is_active BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE public.integrations (
        id UUID PRIMARY KEY,
        account_id UUID NOT NULL,
        name TEXT NOT NULL,
        provider TEXT NOT NULL,
        auth_type TEXT NOT NULL,
        credentials TEXT,
        encrypted_credentials TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const accId = '11111111-1111-4111-8111-111111111111';
    const userId = '22222222-2222-4222-8222-222222222222';
    const contactId = '33333333-3333-4333-8333-333333333333';
    const convId = '44444444-4444-4444-8444-444444444444';
    const msgId = '55555555-5555-4555-8555-555555555555';

    await srcPool.query(
      "INSERT INTO public.accounts (id, name, owner_user_id) VALUES ($1, 'Rehearsal Co', $2)",
      [accId, userId]
    );
    await srcPool.query(
      "INSERT INTO auth.users (id, email, encrypted_password) VALUES ($1, 'admin@rehearsal.test', '$2a$10$legacybcryptplaceholderhash')",
      [userId]
    );
    await srcPool.query(
      "INSERT INTO public.profiles (id, user_id, account_id, account_role, full_name) VALUES ($1, $2, $3, 'owner', 'Rehearsal Admin')",
      [crypto.randomUUID(), userId, accId]
    );
    await srcPool.query(
      "INSERT INTO public.contacts (id, account_id, user_id, phone, name) VALUES ($1, $2, $3, '+15551230001', 'Legacy Lead')",
      [contactId, accId, userId]
    );
    await srcPool.query(
      'INSERT INTO public.whatsapp_config (id, account_id, user_id, phone_number_id, access_token, verify_token, messaging_automation_enabled, voice_calling_enabled, dry_run_mode) VALUES ($1, $2, $3, $4, $5, $6, true, true, false)',
      [
        crypto.randomUUID(),
        accId,
        userId,
        '9988776655',
        encryptWithHexKey('meta-secret-wa-token', OLD_KEY),
        encryptWithHexKey('meta-verify-tok', OLD_KEY),
      ]
    );
    await srcPool.query(
      'INSERT INTO public.conversations (id, account_id, user_id, contact_id) VALUES ($1, $2, $3, $4)',
      [convId, accId, userId, contactId]
    );

    const mediaObjName = `account-${accId}/inbound/photo.jpg`;
    await srcPool.query(
      "INSERT INTO public.messages (id, conversation_id, sender_type, content_type, media_url, message_id) VALUES ($1, $2, 'customer', 'image', $3, 'wamid.reh-1')",
      [
        msgId,
        convId,
        `https://legacy.supabase.co/storage/v1/object/public/chat-media/${mediaObjName}`,
      ]
    );
    await srcPool.query(
      "INSERT INTO public.ai_configs (id, account_id, provider, model, api_key) VALUES ($1, $2, 'openai', 'gpt-4o-mini', $3)",
      [crypto.randomUUID(), accId, encryptWithHexKey('sk-legacy-openai', OLD_KEY)]
    );
    await srcPool.query(
      "INSERT INTO public.integrations (id, account_id, name, provider, auth_type, encrypted_credentials) VALUES ($1, $2, 'Legacy CRM', 'hubspot', 'bearer', $3)",
      [crypto.randomUUID(), accId, encryptWithHexKey('hubspot-token', OLD_KEY)]
    );

    // Physical legacy file + one intentionally missing file
    const filePath = path.join(legacyStorageDir, 'chat-media', mediaObjName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from('jpeg-binary-fixture'));

    await srcPool.query(
      `INSERT INTO storage.objects (id, bucket_id, name, metadata) VALUES
       ($1, 'chat-media', $2, '{"mimetype":"image/jpeg"}'::jsonb),
       ($3, 'chat-media', $4, '{"mimetype":"application/pdf"}'::jsonb)`,
      [
        crypto.randomUUID(),
        mediaObjName,
        crypto.randomUUID(),
        `account-${accId}/inbound/missing-doc.pdf`,
      ]
    );

    await srcPool.end();
  }, 30_000);

  afterAll(async () => {
    if (pgDir) {
      try {
        execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], {
          stdio: 'ignore',
        });
      } catch {}
      fs.rmSync(pgDir, { recursive: true, force: true });
    }
    fs.rmSync(storageDir, { recursive: true, force: true });
    fs.rmSync(legacyStorageDir, { recursive: true, force: true });
  });

  it('migrates DB, auth, safety flags, credentials, storage, syncs updates/deletes, and rolls back on failure', async () => {
    const resetFile = path.join(storageDir, 'admin-reset.json');
    const first = await migrateDatabaseAndAuth({
      sourceUrl,
      targetUrl,
      oldEncryptionKey: OLD_KEY,
      newEncryptionKey: NEW_KEY,
      appRole: 'businzcalls_app',
      adminResetOutputPath: resetFile,
    });

    expect(first.auth.usersMigrated).toBe(1);
    expect(first.auth.resetRequiredCount).toBe(1);
    expect(first.auth.resetTokensIssued).toBe(1);
    expect(first.auth.adminCount).toBe(1);
    expect(first.auth.resetDeliveryFile).toBe(resetFile);
    expect(fs.existsSync(resetFile)).toBe(true);
    expect(first.credentials.whatsappConfigsVerified).toBe(1);
    expect(first.credentials.whatsappVerifyTokensVerified).toBe(1);
    expect(first.credentials.aiConfigsVerified).toBe(1);
    expect(first.credentials.integrationsVerified).toBe(1);
    expect(first.whatsappSafety).toEqual({
      totalConfigs: 1,
      automationDisabledCount: 1,
      voiceDisabledCount: 1,
      dryRunEnabledCount: 1,
    });
    expect(first.schemaAudit.migrationsTracked.length).toBeGreaterThanOrEqual(29);
    expect(first.schemaAudit.unmappedSourceTables).toEqual([]);

    // Admin activation & login verification
    await activateAdminAccount({
      targetUrl,
      email: 'admin@rehearsal.test',
      newPassword: 'StrongAdminPassword123!',
    });
    expect(
      await verifyAdminLogin({
        targetUrl,
        email: 'admin@rehearsal.test',
        password: 'StrongAdminPassword123!',
      })
    ).toBe(true);
    expect(
      await verifyAdminLogin({
        targetUrl,
        email: 'admin@rehearsal.test',
        password: 'WrongPassword',
      })
    ).toBe(false);

    // Update source contact + add & delete a second contact to verify UPDATE and DELETE sync
    const srcPool = new Pool({ connectionString: sourceUrl });
    const tempContactId = crypto.randomUUID();
    await srcPool.query(
      "INSERT INTO public.contacts (id, account_id, user_id, phone, name) VALUES ($1, '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '+15551230002', 'Temp Lead')",
      [tempContactId]
    );
    await srcPool.query(
      "UPDATE public.contacts SET name = 'Updated Lead' WHERE id = '33333333-3333-4333-8333-333333333333'"
    );

    // Intentional failure test: _injectErrorAfterTables must roll back Temp Lead completely
    await expect(
      migrateDatabaseAndAuth({
        sourceUrl,
        targetUrl,
        oldEncryptionKey: OLD_KEY,
        newEncryptionKey: NEW_KEY,
        _injectErrorAfterTables: true,
      })
    ).rejects.toThrow(/Injected migration failure/);

    const tgtPool = new Pool({ connectionString: targetUrl });
    const rolledBackContact = await tgtPool.query(
      'SELECT name FROM public.contacts WHERE id = $1',
      [tempContactId]
    );
    expect(rolledBackContact.rows).toHaveLength(0);

    // Delete Temp Lead from source and sync updated contact
    await srcPool.query('DELETE FROM public.contacts WHERE id = $1', [tempContactId]);
    const second = await migrateDatabaseAndAuth({
      sourceUrl,
      targetUrl,
      oldEncryptionKey: OLD_KEY,
      newEncryptionKey: NEW_KEY,
    });
    expect(second.auth.usersMigrated).toBe(1);
    const updatedContact = await tgtPool.query<{ name: string }>(
      "SELECT name FROM public.contacts WHERE id = '33333333-3333-4333-8333-333333333333'"
    );
    expect(updatedContact.rows[0]?.name).toBe('Updated Lead');
    // Preserves already-activated scrypt password hash
    expect(
      await verifyAdminLogin({
        targetUrl,
        email: 'admin@rehearsal.test',
        password: 'StrongAdminPassword123!',
      })
    ).toBe(true);

    // Strict storage migration aborts on missing file
    await expect(
      migrateStorageAndUrls({
        sourceUrl,
        targetUrl,
        legacyStorageRoot: legacyStorageDir,
        strict: true,
      })
    ).rejects.toThrow(/Storage migration blocked/);

    // Remove intentionally missing object row, then verify strict + idempotent storage migration
    await srcPool.query("DELETE FROM storage.objects WHERE name LIKE '%missing-doc.pdf'");
    const storageReport = await migrateStorageAndUrls({
      sourceUrl,
      targetUrl,
      legacyStorageRoot: legacyStorageDir,
      strict: true,
    });
    expect(storageReport.objectsFound).toBe(1);
    expect(storageReport.filesMigrated).toBe(1);
    expect(storageReport.checksumsVerified).toBe(1);
    expect(storageReport.urlsRewritten).toBe(1);
    expect(storageReport.verifiedReferences).toBe(1);
    expect(storageReport.missingFiles).toHaveLength(0);

    const storageRepeat = await migrateStorageAndUrls({
      sourceUrl,
      targetUrl,
      legacyStorageRoot: legacyStorageDir,
      strict: true,
    });
    expect(storageRepeat.filesMigrated).toBe(0);
    expect(storageRepeat.filesReusedIdempotent).toBe(1);

    // Path traversal rejection
    await srcPool.query(
      "INSERT INTO storage.objects (id, bucket_id, name) VALUES ($1, 'chat-media', '../../etc/passwd')",
      [crypto.randomUUID()]
    );
    await expect(
      migrateStorageAndUrls({
        sourceUrl,
        targetUrl,
        legacyStorageRoot: legacyStorageDir,
        strict: true,
      })
    ).rejects.toThrow(/Path traversal rejected/);

    // Malformed encrypted credential rejection
    await srcPool.query(
      "UPDATE public.whatsapp_config SET access_token = 'not-valid-ciphertext'"
    );
    await expect(
      migrateDatabaseAndAuth({
        sourceUrl,
        targetUrl,
        oldEncryptionKey: OLD_KEY,
        newEncryptionKey: NEW_KEY,
      })
    ).rejects.toThrow(/Failed to decrypt credential/);

    await srcPool.end();

    const msgRes = await tgtPool.query<{ media_url: string }>(
      'SELECT media_url FROM public.messages'
    );
    expect(msgRes.rows[0].media_url).toMatch(/^\/api\/native-storage\/[0-9a-f-]+$/);

    const waRes = await tgtPool.query<{
      access_token: string;
      verify_token: string;
      messaging_automation_enabled: boolean;
      voice_calling_enabled: boolean;
      dry_run_mode: boolean;
    }>(
      'SELECT access_token, verify_token, messaging_automation_enabled, voice_calling_enabled, dry_run_mode FROM public.whatsapp_config'
    );
    expect(() => decryptWithHexKey(waRes.rows[0].access_token, OLD_KEY)).toThrow();
    expect(decryptWithHexKey(waRes.rows[0].access_token, NEW_KEY)).toBe(
      'meta-secret-wa-token'
    );
    expect(decryptWithHexKey(waRes.rows[0].verify_token, NEW_KEY)).toBe(
      'meta-verify-tok'
    );
    expect(waRes.rows[0].messaging_automation_enabled).toBe(false);
    expect(waRes.rows[0].voice_calling_enabled).toBe(false);
    expect(waRes.rows[0].dry_run_mode).toBe(true);
    await tgtPool.end();
  });
});
