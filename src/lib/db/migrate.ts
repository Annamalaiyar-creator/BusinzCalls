import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';

/**
 * Version-controlled SQL migration runner for native PostgreSQL.
 * Uses `MIGRATION_DATABASE_URL` when set (allowing a separate migration role)
 * and falls back to `DATABASE_URL`.
 */
export async function runNativeMigrations(options?: {
  connectionString?: string;
  migrationsDir?: string;
}): Promise<{ applied: string[]; skipped: string[] }> {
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

  try {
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
      if (doneSet.has(file)) {
        skipped.push(file);
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(
          'INSERT INTO public._native_migrations (name) VALUES ($1)',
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
    await pool.end();
  }

  return { applied, skipped };
}
