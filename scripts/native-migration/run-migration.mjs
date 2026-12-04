import { Pool } from 'pg';
import {
  decryptWithHexKey,
  migrateDatabaseAndAuth,
  migrateStorageAndUrls,
} from '../../src/lib/migration/migrator';

const mode = process.argv[2];

async function main() {
  if (mode === 'db') {
    const res = await migrateDatabaseAndAuth({
      sourceUrl: process.env.SOURCE_DB_URL,
      targetUrl: process.env.TARGET_DB_URL,
      oldEncryptionKey: process.env.OLD_ENCRYPTION_KEY,
      newEncryptionKey: process.env.NEW_ENCRYPTION_KEY,
      appRole: process.env.APP_ROLE || 'businzcalls_app',
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (mode === 'storage') {
    const res = await migrateStorageAndUrls({
      sourceUrl: process.env.SOURCE_DB_URL,
      targetUrl: process.env.TARGET_DB_URL,
      legacyStorageRoot: process.env.LEGACY_STORAGE_ROOT,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (mode === 'verify') {
    const pool = new Pool({ connectionString: process.env.TARGET_DB_URL });
    try {
      const counts = await pool.query(
        `SELECT
           (SELECT COUNT(*) FROM public.accounts) AS accounts,
           (SELECT COUNT(*) FROM public.users) AS users,
           (SELECT COUNT(*) FROM public.profiles WHERE account_role IN ('owner', 'admin')) AS admins,
           (SELECT COUNT(*) FROM public.contacts) AS contacts,
           (SELECT COUNT(*) FROM public.conversations) AS conversations,
           (SELECT COUNT(*) FROM public.messages) AS messages,
           (SELECT COUNT(*) FROM public.stored_files) AS stored_files`
      );
      const wa = await pool.query('SELECT access_token FROM public.whatsapp_config');
      for (const r of wa.rows) {
        if (r.access_token) decryptWithHexKey(r.access_token, process.env.NEW_ENCRYPTION_KEY);
      }
      console.log(JSON.stringify({ verified: true, counts: counts.rows[0] }, null, 2));
    } finally {
      await pool.end();
    }
    return;
  }

  throw new Error(`Unknown mode: ${mode}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
