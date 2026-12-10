import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';

export interface TenantScopeContext {
  accountId: string;
  userId?: string | null;
}

const tenantContextStorage = new AsyncLocalStorage<TenantScopeContext>();

export function runWithTenantScope<T>(
  ctx: TenantScopeContext,
  fn: () => Promise<T>
): Promise<T> {
  return tenantContextStorage.run(ctx, fn);
}

const globalForPg = globalThis as unknown as { __businzcallsPgPool?: Pool };

function createPool(): Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is required.');
  }

  const pool = new Pool({
    connectionString,
    max: Number(process.env.PG_POOL_MAX ?? 20),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    application_name: 'businzcalls',
  });

  pool.on('error', (err) => {
    // Log error message only; never log connection strings or credentials.
    console.error('[db/pool] unexpected idle client error:', err.message);
  });

  return pool;
}

export function getPool(): Pool {
  if (!globalForPg.__businzcallsPgPool) {
    globalForPg.__businzcallsPgPool = createPool();
  }
  return globalForPg.__businzcallsPgPool;
}

export async function closePool(): Promise<void> {
  if (globalForPg.__businzcallsPgPool) {
    await globalForPg.__businzcallsPgPool.end();
    delete globalForPg.__businzcallsPgPool;
  }
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<QueryResult<T>> {
  const scope = tenantContextStorage.getStore();
  if (scope) {
    return withTenantTransaction(scope, (client) => client.query<T>(text, params));
  }
  return getPool().query<T>(text, params);
}

/**
 * Run a callback inside a PostgreSQL transaction with transaction-scoped
 * tenant context (`SET LOCAL app.account_id` / `app.user_id`).
 * Using `is_local = true` guarantees tenant context cannot leak across
 * pooled connections even if an error occurs.
 */
export async function withTenantTransaction<T>(
  ctx: { accountId: string; userId?: string | null },
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      "SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true), set_config('app.platform_admin_context', '', true)",
      [ctx.accountId, ctx.userId ?? '']
    );
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function checkDbHealth(): Promise<{
  ok: boolean;
  latencyMs: number;
  error?: string;
}> {
  const start = performance.now();
  try {
    await getPool().query('SELECT 1');
    return { ok: true, latencyMs: Math.round(performance.now() - start) };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : 'Database health check failed',
    };
  }
}
