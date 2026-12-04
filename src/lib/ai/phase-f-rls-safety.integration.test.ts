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
        resolve(typeof addr === 'object' && addr ? addr.port : 55443)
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
import { claimIncomingAiReplyLog, finalizeAiReplyLog } from './reply-logs';

describe.skipIf(!hasLocalPostgres())(
  'Phase F Hotfix RLS & Uncertain Delivery (0001-0005, businzcalls_app)',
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

      pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-phasef-rls-'));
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
        "INSERT INTO public.accounts (name) VALUES ('PhaseF Hotfix Tenant 1') RETURNING id"
      );
      accountId = acc1.rows[0].id;
      const acc2 = await adminPool.query<{ id: string }>(
        "INSERT INTO public.accounts (name) VALUES ('PhaseF Hotfix Tenant 2') RETURNING id"
      );
      otherAccountId = acc2.rows[0].id;

      const usr = await adminPool.query<{ id: string }>(
        "INSERT INTO public.users (email, password_hash) VALUES ('owner@phasef.local', 'scrypt$a$b') RETURNING id"
      );
      userId = usr.rows[0].id;

      await adminPool.query(
        `INSERT INTO public.whatsapp_config (account_id, user_id, phone_number_id, waba_id, display_name, access_token, status, is_default)
         VALUES ($1, $2, 'pn_phasef_1', 'waba_phasef_1', 'Primary', $3, 'connected', true)`,
        [accountId, userId, encrypt('meta_tok_phasef')]
      );

      await adminPool.query(
        `INSERT INTO public.ai_configs (
           account_id, created_by, provider, model, base_url, api_key,
           is_active, auto_reply_enabled, reply_mode, approved_test_numbers, auto_reply_max_per_conversation
         ) VALUES ($1, $2, 'openai_compatible', 'openai/gpt-oss-20b', 'https://api.groq.com/openai/v1', $3, true, true, 'test', ARRAY['+917092996057'], 3)`,
        [accountId, userId, encrypt('gsk_test_key')]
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
        'INSERT INTO public.conversations (account_id, user_id, contact_id, last_inbound_at) VALUES ($1, $2, $3, now()) RETURNING id',
        [accountId, userId, approvedContactId]
      );
      approvedConvId = conv1.rows[0].id;

      const conv2 = await adminPool.query<{ id: string }>(
        'INSERT INTO public.conversations (account_id, user_id, contact_id, last_inbound_at) VALUES ($1, $2, $3, now()) RETURNING id',
        [accountId, userId, unapprovedContactId]
      );
      unapprovedConvId = conv2.rows[0].id;

      const conv3 = await adminPool.query<{ id: string }>(
        'INSERT INTO public.conversations (account_id, user_id, contact_id, ai_autoreply_disabled, last_inbound_at) VALUES ($1, $2, $3, true, now()) RETURNING id',
        [accountId, userId, approvedContactId]
      );
      takeoverConvId = conv3.rows[0].id;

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
        text: 'Hello from Groq Phase F mock!',
        handoff: false,
        usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 },
      });
      h.engineSendText.mockResolvedValue({
        message_id: 'msg-out-pf-1',
        whatsapp_message_id: 'wamid.out.pf.1',
      });
    });

    it('enforces RLS under businzcalls_app and isolates tenants', async () => {
      await expect(
        appPool.query(
          `INSERT INTO public.ai_reply_logs (account_id, conversation_id, reply_status)
           VALUES ($1, $2, 'processing')`,
          [accountId, approvedConvId]
        )
      ).rejects.toThrow(/row-level security/i);

      const wamid = `wamid.pf.rls.${crypto.randomUUID()}`;
      const claim = await claimIncomingAiReplyLog({
        accountId,
        userId,
        conversationId: approvedConvId,
        contactId: approvedContactId,
        incomingMessageId: wamid,
      });
      expect(claim.claimed).toBe(true);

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
        conversationId: approvedConvId,
        contactId: approvedContactId,
        incomingMessageId: wamid,
        replyStatus: 'skipped',
        skippedReason: 'cleanup',
      });
    });

    it('never re-claims a stale processing row after crash between Meta acceptance and log finalization', async () => {
      const wamid = `wamid.pf.crash.${crypto.randomUUID()}`;
      await adminPool.query(
        `INSERT INTO public.messages (conversation_id, message_id, sender_type, content_type, content_text)
         VALUES ($1, $2, 'customer', 'text', 'Hello')`,
        [approvedConvId, wamid]
      );

      // Simulate a worker that claimed & sent to Meta, then crashed 10 minutes ago before finalizing
      await adminPool.query(
        `INSERT INTO public.ai_reply_logs (account_id, conversation_id, contact_id, incoming_message_id, reply_status, created_at)
         VALUES ($1, $2, $3, $4, 'processing', now() - interval '10 minutes')`,
        [accountId, approvedConvId, approvedContactId, wamid]
      );

      await dispatchInboundToAiReply({
        accountId,
        conversationId: approvedConvId,
        contactId: approvedContactId,
        configOwnerUserId: userId,
        inboundMessageId: wamid,
      });

      expect(h.generateReply).not.toHaveBeenCalled();
      expect(h.engineSendText).not.toHaveBeenCalled();
    });

    it('does not automatically retry when Meta delivery status is uncertain (timeout/error after send attempt)', async () => {
      const wamid = `wamid.pf.uncertain.${crypto.randomUUID()}`;
      await adminPool.query(
        `INSERT INTO public.messages (conversation_id, message_id, sender_type, content_type, content_text)
         VALUES ($1, $2, 'customer', 'text', 'Hello uncertain')`,
        [approvedConvId, wamid]
      );

      h.engineSendText.mockRejectedValueOnce(new Error('ETIMEDOUT from Meta'));

      await dispatchInboundToAiReply({
        accountId,
        conversationId: approvedConvId,
        contactId: approvedContactId,
        configOwnerUserId: userId,
        inboundMessageId: wamid,
      });

      // Retry arrives for the same inbound message -> must NOT re-run LLM or Meta!
      await dispatchInboundToAiReply({
        accountId,
        conversationId: approvedConvId,
        contactId: approvedContactId,
        configOwnerUserId: userId,
        inboundMessageId: wamid,
      });

      expect(h.generateReply).toHaveBeenCalledTimes(1);
      expect(h.engineSendText).toHaveBeenCalledTimes(1);

      const { rows } = await adminPool.query<{
        reply_status: string;
        failure_reason: string | null;
      }>(
        `SELECT reply_status, failure_reason FROM public.ai_reply_logs
         WHERE incoming_message_id = $1 AND reply_status = 'processing'`,
        [wamid]
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].failure_reason).toContain('uncertain_meta_delivery');
    });

    it('deduplicates 5 concurrent deliveries into 1 claim, 1 reply, and 1 sent log', async () => {
      const wamid = `wamid.pf.concurrent.${crypto.randomUUID()}`;
      await adminPool.query(
        `INSERT INTO public.messages (conversation_id, message_id, sender_type, content_type, content_text)
         VALUES ($1, $2, 'customer', 'text', 'Pricing please')`,
        [approvedConvId, wamid]
      );

      await Promise.all(
        Array.from({ length: 5 }).map(() =>
          dispatchInboundToAiReply({
            accountId,
            conversationId: approvedConvId,
            contactId: approvedContactId,
            configOwnerUserId: userId,
            inboundMessageId: wamid,
          })
        )
      );

      expect(h.generateReply).toHaveBeenCalledTimes(1);
      expect(h.engineSendText).toHaveBeenCalledTimes(1);

      const { rows } = await adminPool.query<{
        reply_status: string;
        outgoing_message_id: string | null;
        skipped_reason: string | null;
      }>(
        'SELECT reply_status, outgoing_message_id, skipped_reason FROM public.ai_reply_logs WHERE incoming_message_id = $1',
        [wamid]
      );
      expect(rows.filter((r) => r.reply_status === 'sent')).toHaveLength(1);
      expect(
        rows.filter((r) => r.reply_status === 'sent')[0].outgoing_message_id
      ).toBe('wamid.out.pf.1');
      expect(
        rows.filter((r) => r.skipped_reason === 'duplicate_inbound')
      ).toHaveLength(4);
    });

    it('skips non-approved numbers and human takeover with persistent audit rows', async () => {
      const w1 = `wamid.pf.unapp.${crypto.randomUUID()}`;
      const w2 = `wamid.pf.takeover.${crypto.randomUUID()}`;

      await dispatchInboundToAiReply({
        accountId,
        conversationId: unapprovedConvId,
        contactId: unapprovedContactId,
        configOwnerUserId: userId,
        inboundMessageId: w1,
      });
      await dispatchInboundToAiReply({
        accountId,
        conversationId: takeoverConvId,
        contactId: approvedContactId,
        configOwnerUserId: userId,
        inboundMessageId: w2,
      });

      expect(h.generateReply).not.toHaveBeenCalled();
      expect(h.engineSendText).not.toHaveBeenCalled();

      const { rows: r1 } = await adminPool.query<{ skipped_reason: string }>(
        'SELECT skipped_reason FROM public.ai_reply_logs WHERE incoming_message_id = $1',
        [w1]
      );
      const { rows: r2 } = await adminPool.query<{
        skipped_reason: string;
        human_takeover: boolean;
      }>(
        'SELECT skipped_reason, human_takeover FROM public.ai_reply_logs WHERE incoming_message_id = $1',
        [w2]
      );
      expect(r1[0].skipped_reason).toBe('not_in_test_numbers');
      expect(r2[0]).toEqual({
        skipped_reason: 'human_takeover',
        human_takeover: true,
      });
    });
  }
);
