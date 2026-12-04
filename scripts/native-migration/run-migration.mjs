import { Pool } from 'pg';
import {
  activateAdminAccount,
  decryptWithHexKey,
  migrateDatabaseAndAuth,
  migrateStorageAndUrls,
  verifyAdminLogin,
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
      syncDeletes: process.env.SYNC_DELETES !== 'false',
      adminResetOutputPath: process.env.ADMIN_RESET_OUTPUT_PATH || undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (mode === 'storage') {
    const res = await migrateStorageAndUrls({
      sourceUrl: process.env.SOURCE_DB_URL,
      targetUrl: process.env.TARGET_DB_URL,
      legacyStorageRoot: process.env.LEGACY_STORAGE_ROOT,
      strict: true,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (mode === 'activate-admin') {
    const email = process.env.ADMIN_EMAIL;
    const newPassword = process.env.ADMIN_NEW_PASSWORD;
    if (!email || !newPassword) {
      throw new Error('ADMIN_EMAIL and ADMIN_NEW_PASSWORD are required.');
    }
    await activateAdminAccount({
      targetUrl: process.env.TARGET_DB_URL,
      email,
      newPassword,
    });
    const loginOk = await verifyAdminLogin({
      targetUrl: process.env.TARGET_DB_URL,
      email,
      password: newPassword,
    });
    if (!loginOk) {
      throw new Error('Administrator login verification failed after activation.');
    }
    console.log(JSON.stringify({ activated: true, loginVerified: true, email }, null, 2));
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
           (SELECT COUNT(*) FROM public.stored_files) AS stored_files,
           (SELECT COUNT(*) FROM public._native_migrations) AS tracked_migrations`
      );
      const safety = await pool.query(
        `SELECT COUNT(*)::text AS unsafe_count
         FROM public.whatsapp_config
         WHERE messaging_automation_enabled <> false
            OR voice_calling_enabled <> false
            OR dry_run_mode <> true`
      );
      if (Number(safety.rows[0]?.unsafe_count ?? 0) > 0) {
        throw new Error('Unsafe WhatsApp config flags detected in target database.');
      }

      const key = process.env.NEW_ENCRYPTION_KEY;
      const wa = await pool.query('SELECT access_token, verify_token FROM public.whatsapp_config');
      for (const r of wa.rows) {
        if (r.access_token) decryptWithHexKey(r.access_token, key);
        if (r.verify_token) decryptWithHexKey(r.verify_token, key);
      }
      const ai = await pool.query('SELECT api_key, embeddings_api_key FROM public.ai_configs');
      for (const r of ai.rows) {
        if (r.api_key) decryptWithHexKey(r.api_key, key);
        if (r.embeddings_api_key) decryptWithHexKey(r.embeddings_api_key, key);
      }
      const integ = await pool.query('SELECT credentials, encrypted_credentials FROM public.integrations');
      for (const r of integ.rows) {
        if (r.credentials) decryptWithHexKey(r.credentials, key);
        if (r.encrypted_credentials) decryptWithHexKey(r.encrypted_credentials, key);
      }
      const wh = await pool.query('SELECT secret FROM public.webhook_endpoints');
      for (const r of wh.rows) {
        if (r.secret) decryptWithHexKey(r.secret, key);
      }

      console.log(
        JSON.stringify(
          { verified: true, whatsappSafetyEnforced: true, counts: counts.rows[0] },
          null,
          2
        )
      );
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
