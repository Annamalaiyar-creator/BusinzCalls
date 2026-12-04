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
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 55437));
    });
    srv.on('error', reject);
  });
}

describe.skipIf(!hasLocalPostgres())('Phase F PostgreSQL 0005 & Concurrency', () => {
  let pgDir: string;
  let port: number;
  let pool: Pool;
  let accountId: string;
  let conversationId: string;

  beforeAll(async () => {
    pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-phasef-pg-'));
    port = await getFreePort();
    execFileSync('initdb', ['-D', pgDir, '-U', 'postgres', '-A', 'trust'], { stdio: 'ignore' });
    execFileSync(
      'pg_ctl',
      ['-D', pgDir, '-l', path.join(pgDir, 'pg.log'), '-o', `-p ${port} -k ${pgDir} -h 127.0.0.1`, 'start'],
      { stdio: 'ignore' }
    );

    const base = `postgresql://postgres@127.0.0.1:${port}`;
    const rootPool = new Pool({ connectionString: `${base}/postgres` });
    await rootPool.query("CREATE ROLE businzcalls_app LOGIN PASSWORD 'pw' NOSUPERUSER NOBYPASSRLS;");
    await rootPool.query('CREATE DATABASE businzcalls;');
    await rootPool.end();

    const dbUrl = `${base}/businzcalls`;
    for (const f of [
      '0001_native_foundation.sql',
      '0002_native_application_schema.sql',
      '0003_native_realtime_notify.sql',
      '0004_native_realtime_durable.sql',
      '0005_controlled_ai_autoreplies.sql',
    ]) {
      execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-f', path.join(process.cwd(), 'db/migrations', f)], {
        stdio: 'ignore',
      });
    }

    pool = new Pool({ connectionString: dbUrl });
    const acc = await pool.query<{ id: string }>(
      "INSERT INTO public.accounts (name) VALUES ('PhaseF Concurrency') RETURNING id"
    );
    accountId = acc.rows[0].id;
    const usr = await pool.query<{ id: string }>(
      "INSERT INTO public.users (email, password_hash) VALUES ('c@test.local', 'scrypt$a$b') RETURNING id"
    );
    const con = await pool.query<{ id: string }>(
      "INSERT INTO public.contacts (account_id, user_id, phone) VALUES ($1, $2, '+917092996057') RETURNING id",
      [accountId, usr.rows[0].id]
    );
    const conv = await pool.query<{ id: string }>(
      'INSERT INTO public.conversations (account_id, user_id, contact_id) VALUES ($1, $2, $3) RETURNING id',
      [accountId, usr.rows[0].id, con.rows[0].id]
    );
    conversationId = conv.rows[0].id;

    await pool.query(
      `INSERT INTO public.ai_configs (account_id, created_by, provider, model, base_url, api_key)
       VALUES ($1, $2, 'openai_compatible', 'openai/gpt-oss-20b', 'https://api.groq.com/openai/v1', 'enc')`,
      [accountId, usr.rows[0].id]
    );
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
    if (pgDir) {
      try {
        execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
      } catch {}
      fs.rmSync(pgDir, { recursive: true, force: true });
    }
  });

  it('defaults reply_mode to disabled and approved_test_numbers to empty array', async () => {
    const res = await pool.query<{
      reply_mode: string;
      approved_test_numbers: string[];
    }>('SELECT reply_mode, approved_test_numbers FROM public.ai_configs WHERE account_id = $1', [
      accountId,
    ]);
    expect(res.rows[0]).toEqual({
      reply_mode: 'disabled',
      approved_test_numbers: [],
    });
  });

  it('allows only one concurrent atomic claim for the same incoming_message_id', async () => {
    const claimSql = `
      INSERT INTO public.ai_reply_logs (
        account_id, conversation_id, incoming_message_id, reply_status
      ) VALUES ($1, $2, $3, 'processing')
      ON CONFLICT DO NOTHING
      RETURNING id`;

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        pool.query<{ id: string }>(claimSql, [accountId, conversationId, 'wamid.concurrent.1'])
      )
    );
    const winners = results.filter((r) => r.rows.length === 1);
    expect(winners).toHaveLength(1);
  });
});
