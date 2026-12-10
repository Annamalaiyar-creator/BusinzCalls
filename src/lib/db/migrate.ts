import fs from 'node:fs';
import path from 'node:path';
import { Pool, type PoolClient } from 'pg';

const MIGRATION_ADVISORY_LOCK_ID = 728391045;

/**
 * Strip top-level wrapping `BEGIN;` / `COMMIT;` statements from a SQL file
 * so the migration runner can safely wrap each file + its `_native_migrations`
 * history insert inside a single atomic transaction without nested-transaction errors.
 */
function stripOuterTransaction(sql: string): string {
  return sql
    .replace(/^\s*(?:--[^\n]*\n|\s)*BEGIN\s*;\s*/i, '')
    .replace(/\s*COMMIT\s*;\s*(?:--[^\n]*\n|\s)*$/i, '');
}

async function acquireAdvisoryLock(
  client: PoolClient,
  lockTimeoutMs: number,
  assertHealthy: () => void
): Promise<void> {
  const deadline = Date.now() + lockTimeoutMs;
  while (true) {
    assertHealthy();
    const res = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS acquired',
      [MIGRATION_ADVISORY_LOCK_ID]
    );
    if (res.rows[0]?.acquired) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${lockTimeoutMs}ms waiting for migration advisory lock.`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Version-controlled SQL migration runner for native PostgreSQL.
 * Uses `MIGRATION_DATABASE_URL` when set (allowing a separate restricted
 * `businzcalls_migrator` role) and falls back to `DATABASE_URL`.
 *
 * All operations (target verification, bounded advisory lock, history lookup,
 * SQL execution, history insert, and unlock) run on a single dedicated
 * PoolClient so session-level advisory locks can never drift or silently
 * continue on a replacement connection if the lock-holding session drops.
 */
export async function runNativeMigrations(options?: {
  connectionString?: string;
  migrationsDir?: string;
  expectedDatabase?: string;
  expectedUser?: string;
  lockTimeoutMs?: number;
  reapplyAll?: boolean;
}): Promise<{
  applied: string[];
  skipped: string[];
  database: string;
  user: string;
}> {
  const connectionString =
    options?.connectionString ??
    process.env.MIGRATION_DATABASE_URL ??
    process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('MIGRATION_DATABASE_URL or DATABASE_URL is required.');
  }

  const migrationsDir =
    options?.migrationsDir ?? path.join(process.cwd(), 'db', 'migrations');
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000 });
  const applied: string[] = [];
  const skipped: string[] = [];
  let database = '';
  let user = '';
  let client: PoolClient | null = null;
  let lockHeld = false;
  let connectionLost: Error | null = null;

  const assertHealthy = () => {
    if (connectionLost) {
      throw new Error(
        `Migration lock-holding connection failed: ${connectionLost.message}`
      );
    }
  };

  try {
    client = await pool.connect();
    client.on('error', (err) => {
      connectionLost = err;
    });

    const lockTimeoutMs = options?.lockTimeoutMs ?? 30_000;
    await acquireAdvisoryLock(client, lockTimeoutMs, assertHealthy);
    lockHeld = true;

    assertHealthy();
    const idRes = await client.query<{ db: string; usr: string }>(
      'SELECT current_database() AS db, current_user AS usr'
    );
    database = idRes.rows[0]?.db ?? '';
    user = idRes.rows[0]?.usr ?? '';

    if (options?.expectedDatabase && database !== options.expectedDatabase) {
      throw new Error(
        `Target database mismatch: expected "${options.expectedDatabase}", connected to "${database}"`
      );
    }
    if (options?.expectedUser && user !== options.expectedUser) {
      throw new Error(
        `Target migrator role mismatch: expected "${options.expectedUser}", connected as "${user}"`
      );
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS public._native_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const existing = await client.query<{ name: string }>(
      'SELECT name FROM public._native_migrations'
    );
    const doneSet = new Set(existing.rows.map((r) => r.name));

    for (const file of files) {
      assertHealthy();
      if (!options?.reapplyAll && doneSet.has(file)) {
        skipped.push(file);
        continue;
      }

      const rawSql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      const sql = stripOuterTransaction(rawSql);
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(
          `INSERT INTO public._native_migrations (name) VALUES ($1)
           ON CONFLICT (name) DO NOTHING`,
          [file]
        );
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      }
    }
  } finally {
    if (client) {
      if (lockHeld && !connectionLost) {
        await client
          .query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_ID])
          .catch(() => {});
      }
      client.release(Boolean(connectionLost));
    }
    await pool.end().catch(() => {});
  }

  return { applied, skipped, database, user };
}
