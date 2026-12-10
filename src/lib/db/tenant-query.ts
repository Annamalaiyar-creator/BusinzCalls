import * as dbPool from '@/lib/db/pool';

export function isMockedPool(): boolean {
  if (typeof (dbPool.query as unknown as { mock?: unknown }).mock === 'object') {
    return true;
  }
  try {
    const candidate = (
      dbPool as { withTenantTransaction?: typeof dbPool.withTenantTransaction }
    ).withTenantTransaction;
    return typeof candidate !== 'function';
  } catch {
    return true;
  }
}

/**
 * Execute one or more queries with transaction-scoped `app.account_id` set via
 * `withTenantTransaction`, falling back to `dbPool.query` only when `@/lib/db/pool`
 * is replaced by a partial unit-test mock that omits `withTenantTransaction`.
 */
export async function runWithTenantContext<T>(
  accountId: string,
  fn: (queryFn: typeof dbPool.query) => Promise<T>
): Promise<T> {
  if (isMockedPool()) {
    return fn(dbPool.query);
  }
  return dbPool.withTenantTransaction({ accountId }, (client) =>
    fn(((text: string, params?: unknown[]) =>
      client.query(text, params)) as typeof dbPool.query)
  );
}

/**
 * Run an async block with AsyncLocalStorage tenant scope so all `query()` calls
 * inside it automatically execute with `SET LOCAL app.account_id` / `app.user_id`.
 * Falls back to running `fn()` directly when `@/lib/db/pool` is mocked in unit tests.
 */
export async function runWithTenantScopeSafe<T>(
  ctx: { accountId: string; userId?: string | null },
  fn: () => Promise<T>
): Promise<T> {
  if (isMockedPool()) {
    return fn();
  }
  return dbPool.runWithTenantScope(ctx, fn);
}

/**
 * Execute a query using a dedicated service-role pool (`admin`, `auth`, `worker`, `webhook`),
 * falling back to `dbPool.query` only when `@/lib/db/pool` is mocked in unit tests.
 */
export async function runServiceQuery<T extends Record<string, unknown> = Record<string, unknown>>(
  role: Exclude<dbPool.ServiceRoleName, 'app'>,
  sql: string,
  params?: unknown[]
) {
  if (isMockedPool()) {
    return dbPool.query<T>(sql, params);
  }
  return dbPool.serviceQuery<T>(role, sql, params);
}

export function getAdminPoolSafe() {
  if (isMockedPool()) {
    return dbPool.getPool();
  }
  return dbPool.getServicePool('admin');
}

export async function getValidatedAdminPoolSafe() {
  if (isMockedPool()) {
    return dbPool.getPool();
  }
  const pool = dbPool.getServicePool('admin');
  await dbPool.validatePoolIdentity('admin', pool);
  return pool;
}

export async function runWithServiceTransactionSafe<T>(
  role: Exclude<dbPool.ServiceRoleName, 'app'>,
  fn: (queryFn: typeof dbPool.query) => Promise<T>,
  ctx?: { accountId?: string; userId?: string | null }
): Promise<T> {
  if (isMockedPool()) {
    return fn(dbPool.query);
  }
  return dbPool.withServiceTransaction(
    role,
    (client) =>
      fn(((text: string, params?: unknown[]) =>
        client.query(text, params)) as typeof dbPool.query),
    ctx
  );
}
