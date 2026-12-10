import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';

export interface TenantScopeContext {
  accountId: string;
  userId?: string | null;
}

export type ServiceRoleName = 'app' | 'admin' | 'auth' | 'worker' | 'webhook';

const tenantContextStorage = new AsyncLocalStorage<TenantScopeContext>();

export function runWithTenantScope<T>(
  ctx: TenantScopeContext,
  fn: () => Promise<T>
): Promise<T> {
  return tenantContextStorage.run(ctx, fn);
}

const globalForPg = globalThis as unknown as {
  __businzcallsPgPool?: Pool;
  __businzcallsServicePools?: Partial<Record<ServiceRoleName, Pool>>;
};

function validateConnectionString(url: string, label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label} must be a valid PostgreSQL connection URL.`);
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(`${label} must use postgresql:// or postgres:// protocol.`);
  }
}

function createPoolFromUrl(connectionString: string, appName: string): Pool {
  const pool = new Pool({
    connectionString,
    max: Number(process.env.PG_POOL_MAX ?? 20),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    application_name: appName,
  });

  pool.on('error', (err) => {
    // Log error message only; never log connection strings or credentials.
    console.error(`[db/pool:${appName}] unexpected idle client error:`, err.message);
  });

  return pool;
}

function createPool(): Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is required.');
  }
  validateConnectionString(connectionString, 'DATABASE_URL');
  return createPoolFromUrl(connectionString, 'businzcalls');
}

export function getPool(): Pool {
  if (!globalForPg.__businzcallsPgPool) {
    globalForPg.__businzcallsPgPool = createPool();
  }
  return globalForPg.__businzcallsPgPool;
}

const ROLE_ENV_MAP: Record<Exclude<ServiceRoleName, 'app'>, string> = {
  admin: 'ADMIN_DATABASE_URL',
  auth: 'AUTH_DATABASE_URL',
  worker: 'WORKER_DATABASE_URL',
  webhook: 'WEBHOOK_DATABASE_URL',
};

export function getServicePool(role: Exclude<ServiceRoleName, 'app'>): Pool {
  if (!globalForPg.__businzcallsServicePools) {
    globalForPg.__businzcallsServicePools = {};
  }
  const existing = globalForPg.__businzcallsServicePools[role];
  if (existing) return existing;

  const envKey = ROLE_ENV_MAP[role];
  const url = process.env[envKey];
  if (!url) {
    if (process.env.REQUIRE_SEPARATE_DB_ROLES === 'true') {
      throw new Error(`${envKey} is required when REQUIRE_SEPARATE_DB_ROLES=true.`);
    }
    return getPool();
  }
  validateConnectionString(url, envKey);
  const pool = createPoolFromUrl(url, `businzcalls-${role}`);
  globalForPg.__businzcallsServicePools[role] = pool;
  return pool;
}

export async function closePool(): Promise<void> {
  if (globalForPg.__businzcallsPgPool) {
    await globalForPg.__businzcallsPgPool.end();
    delete globalForPg.__businzcallsPgPool;
  }
  if (globalForPg.__businzcallsServicePools) {
    for (const pool of Object.values(globalForPg.__businzcallsServicePools)) {
      if (pool) await pool.end().catch(() => {});
    }
    delete globalForPg.__businzcallsServicePools;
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

export async function serviceQuery<T extends QueryResultRow = QueryResultRow>(
  role: Exclude<ServiceRoleName, 'app'>,
  text: string,
  params?: unknown[]
): Promise<QueryResult<T>> {
  return getServicePool(role).query<T>(text, params);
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

export async function withServiceTransaction<T>(
  role: Exclude<ServiceRoleName, 'app'>,
  fn: (client: PoolClient) => Promise<T>,
  ctx?: { accountId?: string; userId?: string | null }
): Promise<T> {
  const client = await getServicePool(role).connect();
  try {
    await client.query('BEGIN');
    if (ctx?.accountId !== undefined || ctx?.userId !== undefined) {
      await client.query(
        "SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)",
        [ctx.accountId ?? '', ctx.userId ?? '']
      );
    }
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
