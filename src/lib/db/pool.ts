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
  __businzcallsValidatedPools?: WeakMap<Pool, Partial<Record<ServiceRoleName, Promise<void>>>>;
  __businzcallsValidatedClients?: WeakMap<PoolClient, Partial<Record<ServiceRoleName, Promise<void>>>>;
};

const EXPECTED_DB_ROLE: Record<ServiceRoleName, string> = {
  app: 'businzcalls_app',
  admin: 'businzcalls_admin',
  auth: 'businzcalls_auth',
  worker: 'businzcalls_worker',
  webhook: 'businzcalls_webhook',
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

export async function validateClientIdentity(
  role: ServiceRoleName,
  client: PoolClient
): Promise<void> {
  if (!globalForPg.__businzcallsValidatedClients) {
    globalForPg.__businzcallsValidatedClients = new WeakMap();
  }
  const clientCache = globalForPg.__businzcallsValidatedClients.get(client) ?? {};
  const existing = clientCache[role];
  if (existing) {
    return existing;
  }

  const checkPromise = (async () => {
    const { rows } = await client.query<{
      usr: string;
      db: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreaterole: boolean;
      rolcreatedb: boolean;
      has_priv_membership: boolean;
    }>(
      `SELECT
         current_user AS usr,
         current_database() AS db,
         r.rolsuper,
         r.rolbypassrls,
         r.rolcreaterole,
         r.rolcreatedb,
         (
           (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_admin') AND pg_has_role(current_user, 'businzcalls_admin', 'MEMBER'))
           OR (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_auth') AND pg_has_role(current_user, 'businzcalls_auth', 'MEMBER'))
           OR (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_worker') AND pg_has_role(current_user, 'businzcalls_worker', 'MEMBER'))
           OR (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_webhook') AND pg_has_role(current_user, 'businzcalls_webhook', 'MEMBER'))
           OR (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_migrator') AND pg_has_role(current_user, 'businzcalls_migrator', 'MEMBER'))
         ) AS has_priv_membership
       FROM pg_roles r
       WHERE r.rolname = current_user`
    );

    const row = rows[0];
    if (!row) {
      throw new Error(`Unable to verify database role identity for "${role}" connection.`);
    }

    if (row.rolsuper || row.rolbypassrls) {
      throw new Error(
        `Database role "${row.usr}" for "${role}" pool must not have SUPERUSER or BYPASSRLS privileges.`
      );
    }

    const expectedDb = process.env.EXPECTED_DATABASE_NAME?.trim();
    if (expectedDb && row.db !== expectedDb) {
      throw new Error(
        `Database "${row.db}" for "${role}" pool does not match expected database "${expectedDb}".`
      );
    }

    if (process.env.REQUIRE_SEPARATE_DB_ROLES === 'true') {
      const expectedRole = EXPECTED_DB_ROLE[role];
      if (row.usr !== expectedRole) {
        throw new Error(
          `Strict DB role mismatch for "${role}" pool: connected as "${row.usr}", expected "${expectedRole}".`
        );
      }
      if (row.rolcreaterole || row.rolcreatedb) {
        throw new Error(
          `Runtime role "${row.usr}" for "${role}" pool must not have CREATEROLE or CREATEDB privileges.`
        );
      }
      if (role === 'app' && row.has_priv_membership) {
        throw new Error(
          `Ordinary app role "${row.usr}" must not inherit privileged service or migrator roles.`
        );
      }
    }
  })().catch((err) => {
    const cache = globalForPg.__businzcallsValidatedClients?.get(client);
    if (cache) delete cache[role];
    throw err;
  });

  clientCache[role] = checkPromise;
  globalForPg.__businzcallsValidatedClients.set(client, clientCache);
  return checkPromise;
}

export async function validatePoolIdentity(
  role: ServiceRoleName,
  pool: Pool = role === 'app' ? getPool() : getServicePool(role)
): Promise<void> {
  const client = await pool.connect();
  let failed = false;
  try {
    await validateClientIdentity(role, client);
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    client.release(failed);
  }
}

export async function getValidatedPool(): Promise<Pool> {
  const pool = getPool();
  await validatePoolIdentity('app', pool);
  return pool;
}

export async function getValidatedServicePool(
  role: Exclude<ServiceRoleName, 'app'>
): Promise<Pool> {
  const pool = getServicePool(role);
  await validatePoolIdentity(role, pool);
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
  const pool = getPool();
  const client = await pool.connect();
  let validationFailed = false;
  try {
    await validateClientIdentity('app', client);
    return await client.query<T>(text, params);
  } catch (err) {
    validationFailed = true;
    throw err;
  } finally {
    client.release(validationFailed);
  }
}

export async function serviceQuery<T extends QueryResultRow = QueryResultRow>(
  role: Exclude<ServiceRoleName, 'app'>,
  text: string,
  params?: unknown[]
): Promise<QueryResult<T>> {
  const pool = getServicePool(role);
  const client = await pool.connect();
  let validationFailed = false;
  try {
    await validateClientIdentity(role, client);
    return await client.query<T>(text, params);
  } catch (err) {
    validationFailed = true;
    throw err;
  } finally {
    client.release(validationFailed);
  }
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
  const pool = getPool();
  const client = await pool.connect();
  let validationFailed = false;
  try {
    await validateClientIdentity('app', client);
    await client.query('BEGIN');
    await client.query(
      "SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true), set_config('app.platform_admin_context', '', true)",
      [ctx.accountId, ctx.userId ?? '']
    );
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    validationFailed = true;
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release(validationFailed);
  }
}

export async function withServiceTransaction<T>(
  role: Exclude<ServiceRoleName, 'app'>,
  fn: (client: PoolClient) => Promise<T>,
  ctx?: { accountId?: string; userId?: string | null }
): Promise<T> {
  const pool = getServicePool(role);
  const client = await pool.connect();
  let validationFailed = false;
  try {
    await validateClientIdentity(role, client);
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
    validationFailed = true;
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release(validationFailed);
  }
}

export async function checkDbHealth(): Promise<{
  ok: boolean;
  latencyMs: number;
  error?: string;
}> {
  const start = performance.now();
  try {
    await query('SELECT 1');
    if (process.env.REQUIRE_SEPARATE_DB_ROLES === 'true') {
      const roles: Array<Exclude<ServiceRoleName, 'app'>> = [
        'admin',
        'auth',
        'worker',
        'webhook',
      ];
      for (const r of roles) {
        await serviceQuery(r, 'SELECT 1');
      }
    }
    return { ok: true, latencyMs: Math.round(performance.now() - start) };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : 'Database health check failed',
    };
  }
}
