import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';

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

/**
 * Version-controlled SQL migration runner for native PostgreSQL.
 * Uses `MIGRATION_DATABASE_URL` when set (allowing a separate restricted
 * `businzcalls_migrator` role) and falls back to `DATABASE_URL`.
 */
export async function runNativeMigrations(options?: {
  connectionString?: string;
  migrationsDir?: string;
  expectedDatabase?: string;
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

  try {
    await pool.query('SELECT pg_advisory_lock(728391045)');

    const idRes = await pool.query<{ db: string; usr: string }>(
      'SELECT current_database() AS db, current_user AS usr'
    );
    database = idRes.rows[0]?.db ?? '';
    user = idRes.rows[0]?.usr ?? '';

    if (options?.expectedDatabase && database !== options.expectedDatabase) {
      throw new Error(
        `Target database mismatch: expected "${options.expectedDatabase}", connected to "${database}"`
      );
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS public._native_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const existing = await pool.query<{ name: string }>(
      'SELECT name FROM public._native_migrations'
    );
    const doneSet = new Set(existing.rows.map((r) => r.name));

    for (const file of files) {
      if (!options?.reapplyAll && doneSet.has(file)) {
        skipped.push(file);
        continue;
      }

      const rawSql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      const sql = stripOuterTransaction(rawSql);
      const client = await pool.connect();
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
      } finally {
        client.release();
      }
    }
  } finally {
    await pool.query('SELECT pg_advisory_unlock(728391045)').catch(() => {});
    await pool.end();
  }

  return { applied, skipped, database, user };
}
