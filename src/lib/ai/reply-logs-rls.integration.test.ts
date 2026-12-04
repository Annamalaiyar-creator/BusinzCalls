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

const h = vi.hoisted(() => ({
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  sendTypingIndicator: vi.fn(),
  retrieveKnowledge: vi.fn(async () => []),
  logAiUsage: vi.fn(async () => undefined),
}));

vi.mock('./generate', () => ({ generateReply: h.generateReply }));
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }));
vi.mock('./usage', () => ({ logAiUsage: h.logAiUsage }));
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/whatsapp/meta-api')>();
  return {
    ...orig,
    sendTypingIndicator: h.sendTypingIndicator,
  };
});
vi.mock('@/lib/flows/meta-send', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/flows/meta-send')>();
  return {
    ...orig,
    engineSendText: h.engineSendText,
  };
});

import { closePool } from '@/lib/db/pool';
import { encrypt } from '@/lib/whatsapp/encryption';
import { dispatchInboundToAiReply } from './auto-reply';
import {
  claimIncomingAiReplyLog,
  finalizeAiReplyLog,
} from './reply-logs';

describe.skipIf(!hasLocalPostgres())(
  'AI Reply Logs RLS & End-to-End under businzcalls_app',
  () => {
    let pgDir: string;
    let port: number;
    let adminPool: Pool;
    let appPool: Pool;
    let prevDbUrl: string | undefined;
    let prevEncKey: string | undefined;

    let accountId: string;
    let otherAccountId: string;
    let userId: string;
    let primaryWaId: string;
    let secondaryWaId: string;
    let approvedContactId: string;
    let unapprovedContactId: string;
    let approvedConvId: string;
    let unapprovedConvId: string;
    let takeoverConvId: string;

    beforeAll(async () => {
      prevDbUrl = process.env.DATABASE_URL;
      prevEncKey = process.env.ENCRYPTION_KEY;
      process.env.ENCRYPTION_KEY =
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-rls-ai-pg-'));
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
        "CREATE ROLE businzcalls_app LOGIN PASSWORD 'app_rls_pw' NOSUPERUSER NOBYPASSRLS;"
      );
      await rootPool.query('CREATE DATABASE businzcalls;');
      await rootPool.end();

      const adminDbUrl = `${base}/businzcalls`;
      const appDbUrl = `postgresql://businzcalls_app:app_rls_pw@127.0.0.1:${port}/businzcalls`;

      for (const f of [
        '0001_native_foundation.sql',
        '0002_native_application_schema.sql',
        '0003_native_realtime_notify.sql',
        '0004_native_realtime_durable.sql',
        '0005_controlled_ai_autoreplies.sql',
        '0006_multi_whatsapp_accounts.sql',
      ]) {
        execFileSync(
          'psql',
          [
            adminDbUrl,
            '-v',
            'ON_ERROR_STOP=1',
            '-f',
            path.join(process.cwd(), 'db/migrations', f),
          ],
          { stdio: 'ignore' }
        );
      }

      adminPool = new Pool({ connectionString: adminDbUrl });
      await adminPool.query(
        'GRANT USAGE ON SCHEMA public TO businzcalls_app; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO businzcalls_app; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO businzcalls_app; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO businzcalls_app;'
      );

      const acc1 = await adminPool.query<{ id: string }>(
        "INSERT INTO public.accounts (name) VALUES ('RLS Test Tenant 1') RETURNING id"
      );
      accountId = acc1.rows[0].id;
      const acc2 = await adminPool.query<{ id: string }>(
        "INSERT INTO public.accounts (name) VALUES ('RLS Test Tenant 2') RETURNING id"
      );
      otherAccountId = acc2.rows[0].id;

      const usr = await adminPool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('owner@rls.local', 'scrypt$a$b') RETURNING id"
      );
      userId = usr.rows[0].id;

      const wa1 = await adminPool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (account_id, user_id, phone_number_id, waba_id, display_name, access_token, status, is_default, is_active)
         VALUES ($1, $2, 'pn_rls_1', 'waba_rls_1', 'Primary', $3, 'connected', true, true)
         RETURNING id`,
        [accountId, userId, encrypt('meta_tok_1')]
      );
      primaryWaId = wa1.rows[0].id;

      const wa2 = await adminPool.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (account_id, user_id, phone_number_id, waba_id, display_name, access_token, status, is_default, is_active)
         VALUES ($1, $2, 'pn_rls_2', 'waba_rls_2', 'Secondary', $3, 'connected', false, true)
         RETURNING id`,
        [accountId, userId, encrypt('meta_tok_2')]
      );
      secondaryWaId = wa2.rows[0].id;

      await adminPool.query(
        `INSERT INTO public.ai_configs (
           account_id, whatsapp_config_id, created_by, provider, model, base_url, api_key,
           is_active, auto_reply_enabled, reply_mode, approved_test_numbers, auto_reply_max_per_conversation
         ) VALUES
           ($1, $2, $3, 'openai_compatible', 'openai/gpt-oss-20b', 'https://api.groq.com/openai/v1', $4, true, true, 'test', ARRAY['+917092996057'], 3),
           ($1, $5, $3, 'openai_compatible', 'openai/gpt-oss-20b', 'https://api.groq.com/openai/v1', $4, true, false, 'disabled', ARRAY[]::TEXT[], 3)`,
        [accountId, primaryWaId, userId, encrypt('gsk_test_key'), secondaryWaId]
      );

      const c1 = await adminPool.query<{ id: string }>(
        "INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES ($1, $2, '+917092996057', 'Approved Customer') RETURNING id",
        [accountId, userId]
      );
      approvedContactId = c1.rows[0].id;

      const c2 = await adminPool.query<{ id: string }>(
        "INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES ($1, $2, '+919999988888', 'Unapproved Customer') RETURNING id",
        [accountId, userId]
      );
      unapprovedContactId = c2.rows[0].id;

      const conv1 = await adminPool.query<{ id: string }>(
        'INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id, last_inbound_at) VALUES ($1, $2, $3, $4, now()) RETURNING id',
        [accountId, userId, approvedContactId, primaryWaId]
      );
      approvedConvId = conv1.rows[0].id;

      const conv2 = await adminPool.query<{ id: string }>(
        'INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id, last_inbound_at) VALUES ($1, $2, $3, $4, now()) RETURNING id',
        [accountId, userId, unapprovedContactId, primaryWaId]
      );
      unapprovedConvId = conv2.rows[0].id;

      const conv3 = await adminPool.query<{ id: string }>(
        'INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id, ai_autoreply_disabled, last_inbound_at) VALUES ($1, $2, $3, $4, true, now()) RETURNING id',
        [accountId, userId, approvedContactId, secondaryWaId]
      );
      takeoverConvId = conv3.rows[0].id;

      // Point app's pool exclusively at non-superuser businzcalls_app
      await closePool();
      process.env.DATABASE_URL = appDbUrl;
      appPool = new Pool({ connectionString: appDbUrl });
    }, 35_000);

    afterAll(async () => {
      await closePool();
      await appPool?.end();
      await adminPool?.end();
      if (prevDbUrl !== undefined) process.env.DATABASE_URL = prevDbUrl;
      else delete process.env.DATABASE_URL;
      if (prevEncKey !== undefined) process.env.ENCRYPTION_KEY = prevEncKey;
      else delete process.env.ENCRYPTION_KEY;
      if (pgDir) {
        try {
          execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], {
            stdio: 'ignore',
          });
        } catch {}
        fs.rmSync(pgDir, { recursive: true, force: true });
      }
    });

    beforeEach(() => {
      vi.clearAllMocks();
      h.generateReply.mockResolvedValue({
        text: 'Hello from Groq mock!',
        handoff: false,
        usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
      });
      h.engineSendText.mockResolvedValue({
        message_id: 'msg-out-1',
        whatsapp_message_id: 'wamid.out.1',
      });
    });

    it('rejects unscoped INSERT without tenant context under businzcalls_app RLS', async () => {
      await expect(
        appPool.query(
          `INSERT INTO public.ai_reply_logs (account_id, conversation_id, reply_status)
           VALUES ($1, $2, 'processing')`,
          [accountId, approvedConvId]
        )
      ).rejects.toThrow(/row-level security/i);
    });

    it('rejects wrong tenant context and isolates audit rows', async () => {
      const wamid = `wamid.rls.claim.${crypto.randomUUID()}`;
      const claim = await claimIncomingAiReplyLog({
        accountId,
        userId,
        whatsappConfigId: primaryWaId,
        conversationId: approvedConvId,
        contactId: approvedContactId,
        incomingMessageId: wamid,
      });
      expect(claim.claimed).toBe(true);
      expect(claim.claimId).toBeTruthy();

      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.account_id', $1, true)", [
          otherAccountId,
        ]);
        const wrongRead = await client.query(
          'SELECT id FROM public.ai_reply_logs WHERE id = $1',
          [claim.claimId]
        );
        expect(wrongRead.rows).toHaveLength(0);
        await client.query('COMMIT');
      } finally {
        client.release();
      }

      await finalizeAiReplyLog(claim.claimId, {
        accountId,
        whatsappConfigId: primaryWaId,
        conversationId: approvedConvId,
        contactId: approvedContactId,
        incomingMessageId: wamid,
        replyStatus: 'skipped',
        skippedReason: 'test_cleanup',
      });
    });

    it('fails closed when claim cannot be acquired (missing accountId / RLS failure) and never calls AI or Meta', async () => {
      const badClaim = await claimIncomingAiReplyLog({
        accountId: '',
        conversationId: approvedConvId,
        incomingMessageId: 'wamid.bad',
      });
      expect(badClaim.claimed).toBe(false);
      expect(badClaim.reason).toBe('claim_error');

      await dispatchInboundToAiReply({
        accountId: '',
        conversationId: approvedConvId,
        contactId: approvedContactId,
        configOwnerUserId: userId,
        inboundMessageId: 'wamid.bad.2',
        whatsappConfigId: primaryWaId,
      });
      expect(h.generateReply).not.toHaveBeenCalled();
      expect(h.engineSendText).not.toHaveBeenCalled();
    });

    it('deduplicates 5 concurrent webhook dispatches into 1 claim, 1 Meta reply, and 1 sent audit log', async () => {
      const wamid = `wamid.concurrent.${crypto.randomUUID()}`;
      await adminPool.query(
        `INSERT INTO public.messages (conversation_id, whatsapp_config_id, message_id, sender_type, content_type, content_text)
         VALUES ($1, $2, $3, 'customer', 'text', 'Need pricing info')`,
        [approvedConvId, primaryWaId, wamid]
      );

      await Promise.all(
        Array.from({ length: 5 }).map(() =>
          dispatchInboundToAiReply({
            accountId,
            conversationId: approvedConvId,
            contactId: approvedContactId,
            configOwnerUserId: userId,
            inboundMessageId: wamid,
            whatsappConfigId: primaryWaId,
          })
        )
      );

      expect(h.generateReply).toHaveBeenCalledTimes(1);
      expect(h.engineSendText).toHaveBeenCalledTimes(1);

      const { rows: logs } = await adminPool.query<{
        reply_status: string;
        outgoing_message_id: string | null;
        skipped_reason: string | null;
      }>(
        'SELECT reply_status, outgoing_message_id, skipped_reason FROM public.ai_reply_logs WHERE account_id = $1 AND incoming_message_id = $2 ORDER BY created_at ASC',
        [accountId, wamid]
      );

      const sent = logs.filter((l) => l.reply_status === 'sent');
      const dupes = logs.filter((l) => l.skipped_reason === 'duplicate_inbound');
      expect(sent).toHaveLength(1);
      expect(sent[0].outgoing_message_id).toBe('wamid.out.1');
      expect(dupes).toHaveLength(4);
    });

    it('skips non-approved numbers and human takeover while logging skipped audit rows', async () => {
      const wamidUnapproved = `wamid.unapp.${crypto.randomUUID()}`;
      await dispatchInboundToAiReply({
        accountId,
        conversationId: unapprovedConvId,
        contactId: unapprovedContactId,
        configOwnerUserId: userId,
        inboundMessageId: wamidUnapproved,
        whatsappConfigId: primaryWaId,
      });

      const wamidTakeover = `wamid.takeover.${crypto.randomUUID()}`;
      await dispatchInboundToAiReply({
        accountId,
        conversationId: takeoverConvId,
        contactId: approvedContactId,
        configOwnerUserId: userId,
        inboundMessageId: wamidTakeover,
        whatsappConfigId: secondaryWaId,
      });

      expect(h.generateReply).not.toHaveBeenCalled();
      expect(h.engineSendText).not.toHaveBeenCalled();

      const { rows: unappLogs } = await adminPool.query<{
        reply_status: string;
        skipped_reason: string;
        whatsapp_config_id: string | null;
      }>(
        'SELECT reply_status, skipped_reason, whatsapp_config_id FROM public.ai_reply_logs WHERE incoming_message_id = $1',
        [wamidUnapproved]
      );
      expect(unappLogs[0]).toEqual({
        reply_status: 'skipped',
        skipped_reason: 'not_in_test_numbers',
        whatsapp_config_id: primaryWaId,
      });

      const { rows: takeoverLogs } = await adminPool.query<{
        reply_status: string;
        skipped_reason: string;
        whatsapp_config_id: string | null;
      }>(
        'SELECT reply_status, skipped_reason, whatsapp_config_id FROM public.ai_reply_logs WHERE incoming_message_id = $1',
        [wamidTakeover]
      );
      expect(takeoverLogs[0]).toEqual({
        reply_status: 'skipped',
        skipped_reason: 'mode_disabled',
        whatsapp_config_id: secondaryWaId,
      });
    });

    it('backfills historical null whatsapp_config_id via 0007 idempotently and preserves all data during multi-number recovery (G2/G4)', async () => {
      const histWamid = `wamid.hist.0007.${crypto.randomUUID()}`;
      await adminPool.query(
        `INSERT INTO public.ai_reply_logs (account_id, whatsapp_config_id, conversation_id, contact_id, incoming_message_id, reply_status, skipped_reason)
         VALUES ($1, NULL, $2, $3, $4, 'skipped', 'not_in_test_numbers')`,
        [accountId, approvedConvId, approvedContactId, histWamid]
      );

      // Run 0007 twice to verify idempotency and non-destructive backfill
      for (let i = 0; i < 2; i += 1) {
        execFileSync(
          'psql',
          [
            `postgresql://postgres@127.0.0.1:${port}/businzcalls`,
            '-v',
            'ON_ERROR_STOP=1',
            '-f',
            path.join(
              process.cwd(),
              'db/migrations/0007_ai_reply_logs_backfill.sql'
            ),
          ],
          { stdio: 'ignore' }
        );
      }

      const { rows: backfilled } = await adminPool.query<{
        whatsapp_config_id: string | null;
      }>(
        'SELECT whatsapp_config_id FROM public.ai_reply_logs WHERE incoming_message_id = $1',
        [histWamid]
      );
      expect(backfilled[0].whatsapp_config_id).toBe(primaryWaId);

      // G4 multi-number recovery rehearsal: isolate secondaryWaId without losing any records
      await adminPool.query(
        'UPDATE public.whatsapp_config SET is_active = false WHERE id = $1',
        [secondaryWaId]
      );
      const { rows: activeCounts } = await adminPool.query<{
        active_count: number;
        total_count: number;
        conv_count: number;
        ai_count: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM public.whatsapp_config WHERE account_id = $1 AND is_active = true) AS active_count,
           (SELECT count(*)::int FROM public.whatsapp_config WHERE account_id = $1) AS total_count,
           (SELECT count(*)::int FROM public.conversations WHERE account_id = $1) AS conv_count,
           (SELECT count(*)::int FROM public.ai_configs WHERE account_id = $1) AS ai_count`,
        [accountId]
      );
      expect(activeCounts[0]).toEqual({
        active_count: 1,
        total_count: 2,
        conv_count: 3,
        ai_count: 2,
      });

      // Restore secondaryWaId cleanly
      await adminPool.query(
        'UPDATE public.whatsapp_config SET is_active = true WHERE id = $1',
        [secondaryWaId]
      );
    });
  }
);
