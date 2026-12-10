import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from './schema';
import { getPool, getValidatedPool } from './pool';

export function getDb() {
  if (process.env.REQUIRE_SEPARATE_DB_ROLES === 'true') {
    throw new Error('Use getValidatedDb() or validated query/transaction helpers when REQUIRE_SEPARATE_DB_ROLES=true.');
  }
  return drizzle(getPool(), { schema });
}

export async function getValidatedDb() {
  const pool = await getValidatedPool();
  return drizzle(pool, { schema });
}

export {
  checkDbHealth,
  closePool,
  getPool,
  getValidatedPool,
  query,
  withTenantTransaction,
} from './pool';
export * as schema from './schema';
