import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';
import { TABLE_MIGRATION_ORDER } from './table-mapping';
import { runNativeMigrations } from '../db/migrate';
import { readTenantFile, writeTenantFile } from '../storage/native-storage';

const IV_LENGTH = 16;

function parseAesKey(hexKey: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(hexKey)) {
    throw new Error('Encryption key must be a 64-character hex string.');
  }
  return Buffer.from(hexKey, 'hex');
}

export function encryptWithHexKey(plaintext: string, hexKey: string): string {
  const key = parseAesKey(hexKey);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptWithHexKey(ciphertext: string, hexKey: string): string {
  const parts = ciphertext.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted format.');
  }
  const [ivHex, authTagHex, encryptedHex] = parts;
  const key = parseAesKey(hexKey);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

function reencryptIfPresent(
  value: unknown,
  oldKeyHex: string,
  newKeyHex: string
): string | null {
  if (typeof value !== 'string' || value.length === 0) return value === '' ? '' : null;
  const parts = value.split(':');
  let plaintext: string;
  if (parts.length === 3 && /^[0-9a-fA-F]+$/.test(parts[0])) {
    plaintext = decryptWithHexKey(value, oldKeyHex);
  } else {
    plaintext = value;
  }
  return encryptWithHexKey(plaintext, newKeyHex);
}

function parseVectorToFloatArray(value: unknown): number[] | null {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(',').map((n) => Number(n.trim()));
    }
  }
  return null;
}

export interface TableMigrationReport {
  table: string;
  sourceCount: number;
  targetCount: number;
  insertedCount: number;
  status: 'ok' | 'skipped_missing_source';
}

export interface AuthMigrationReport {
  usersMigrated: number;
  resetRequiredCount: number;
  resetTokensIssued: number;
  adminCount: number;
}

export interface CredentialVerificationReport {
  whatsappConfigsVerified: number;
  aiConfigsVerified: number;
  integrationsVerified: number;
  webhookEndpointsVerified: number;
}

export interface StorageMigrationReport {
  objectsFound: number;
  filesMigrated: number;
  totalBytes: number;
  checksumsVerified: number;
  urlsRewritten: number;
  missingFiles: string[];
}

export interface MigrationResult {
  tables: TableMigrationReport[];
  auth: AuthMigrationReport;
  credentials: CredentialVerificationReport;
}

export async function migrateDatabaseAndAuth(params: {
  sourceUrl: string;
  targetUrl: string;
  oldEncryptionKey: string;
  newEncryptionKey: string;
  appRole?: string;
}): Promise<MigrationResult> {
  await runNativeMigrations({ connectionString: params.targetUrl });

  const sourcePool = new Pool({ connectionString: params.sourceUrl });
  const targetPool = new Pool({ connectionString: params.targetUrl });

  try {
    const tableReports: TableMigrationReport[] = [];
    let resetRequiredCount = 0;
    let resetTokensIssued = 0;

    for (const spec of TABLE_MIGRATION_ORDER) {
      const existsRes = await sourcePool.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.tables
           WHERE table_schema = $1 AND table_name = $2
         ) AS exists`,
        [spec.sourceSchema, spec.sourceTable]
      );
      if (!existsRes.rows[0]?.exists) {
        tableReports.push({
          table: `${spec.sourceSchema}.${spec.sourceTable}`,
          sourceCount: 0,
          targetCount: 0,
          insertedCount: 0,
          status: 'skipped_missing_source',
        });
        continue;
      }

      if (spec.sourceSchema === 'auth' && spec.sourceTable === 'users') {
        const usersRes = await sourcePool.query<{
          id: string;
          email: string;
          encrypted_password: string | null;
          created_at: string;
          updated_at: string;
        }>(`SELECT id, email, encrypted_password, created_at, updated_at FROM auth.users`);

        let inserted = 0;
        for (const u of usersRes.rows) {
          const isNativeScrypt =
            typeof u.encrypted_password === 'string' &&
            u.encrypted_password.startsWith('scrypt$');
          const passwordHash = isNativeScrypt
            ? u.encrypted_password!
            : '!RESET_REQUIRED';

          const ins = await targetPool.query(
            `INSERT INTO public.users (id, email, password_hash, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (id) DO NOTHING`,
            [u.id, u.email.toLowerCase(), passwordHash, u.created_at, u.updated_at]
          );
          if (ins.rowCount) inserted++;

          if (!isNativeScrypt) {
            resetRequiredCount++;
            const rawToken = crypto.randomBytes(32).toString('base64url');
            const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
            await targetPool.query(
              `INSERT INTO public.password_reset_tokens (user_id, token_hash, expires_at)
               VALUES ($1, $2, now() + interval '24 hours')
               ON CONFLICT (token_hash) DO NOTHING`,
              [u.id, tokenHash]
            );
            resetTokensIssued++;
          }
        }

        const tgtCountRes = await targetPool.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM public.users'
        );
        tableReports.push({
          table: 'auth.users -> public.users',
          sourceCount: usersRes.rows.length,
          targetCount: Number(tgtCountRes.rows[0]?.cnt ?? 0),
          insertedCount: inserted,
          status: 'ok',
        });
        continue;
      }

      const targetColsRes = await targetPool.query<{
        column_name: string;
        is_generated: string;
        data_type: string;
      }>(
        `SELECT column_name, is_generated, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1`,
        [spec.targetTable]
      );
      const sourceColsRes = await sourcePool.query<{ column_name: string }>(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2`,
        [spec.sourceSchema, spec.sourceTable]
      );
      const sourceColSet = new Set(sourceColsRes.rows.map((r) => r.column_name));
      const copyCols = targetColsRes.rows
        .filter((c) => c.is_generated === 'NEVER' && sourceColSet.has(c.column_name))
        .map((c) => c.column_name);
      const jsonCols = new Set(
        targetColsRes.rows
          .filter((c) => c.data_type === 'jsonb' || c.data_type === 'json')
          .map((c) => c.column_name)
      );

      const srcRowsRes = await sourcePool.query<Record<string, unknown>>(
        `SELECT ${copyCols.map((c) => `"${c}"`).join(', ')}
         FROM "${spec.sourceSchema}"."${spec.sourceTable}"`
      );

      let inserted = 0;
      for (const row of srcRowsRes.rows) {
        const values = copyCols.map((col) => {
          let val = row[col];
          if (spec.targetTable === 'whatsapp_config' && col === 'access_token') {
            val = reencryptIfPresent(val, params.oldEncryptionKey, params.newEncryptionKey);
          } else if (
            spec.targetTable === 'ai_configs' &&
            (col === 'api_key' || col === 'embeddings_api_key')
          ) {
            val = reencryptIfPresent(val, params.oldEncryptionKey, params.newEncryptionKey);
          } else if (
            spec.targetTable === 'integrations' &&
            (col === 'credentials' || col === 'encrypted_credentials')
          ) {
            if (col === 'encrypted_credentials' && val === '') return '';
            val = reencryptIfPresent(val, params.oldEncryptionKey, params.newEncryptionKey);
          } else if (spec.targetTable === 'webhook_endpoints' && col === 'secret') {
            val = reencryptIfPresent(val, params.oldEncryptionKey, params.newEncryptionKey);
          } else if (spec.targetTable === 'ai_knowledge_chunks' && col === 'embedding') {
            val = parseVectorToFloatArray(val);
          } else if (jsonCols.has(col) && val !== null && val !== undefined) {
            val = JSON.stringify(val);
          }
          return val;
        });

        const placeholders = copyCols.map((col, idx) =>
          jsonCols.has(col) ? `$${idx + 1}::jsonb` : `$${idx + 1}`
        );

        const ins = await targetPool.query(
          `INSERT INTO public."${spec.targetTable}" (${copyCols.map((c) => `"${c}"`).join(', ')})
           VALUES (${placeholders.join(', ')})
           ON CONFLICT ("${spec.conflictTarget}") DO NOTHING`,
          values
        );
        if (ins.rowCount) inserted++;
      }

      const tgtCountRes = await targetPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public."${spec.targetTable}"`
      );
      tableReports.push({
        table: spec.targetTable,
        sourceCount: srcRowsRes.rows.length,
        targetCount: Number(tgtCountRes.rows[0]?.cnt ?? 0),
        insertedCount: inserted,
        status: 'ok',
      });
    }

    // Verify credentials decrypt cleanly with newEncryptionKey
    const waRows = await targetPool.query<{ access_token: string }>(
      'SELECT access_token FROM public.whatsapp_config'
    );
    for (const r of waRows.rows) {
      if (r.access_token) decryptWithHexKey(r.access_token, params.newEncryptionKey);
    }

    const aiRows = await targetPool.query<{ api_key: string; embeddings_api_key: string | null }>(
      'SELECT api_key, embeddings_api_key FROM public.ai_configs'
    );
    for (const r of aiRows.rows) {
      if (r.api_key) decryptWithHexKey(r.api_key, params.newEncryptionKey);
      if (r.embeddings_api_key) decryptWithHexKey(r.embeddings_api_key, params.newEncryptionKey);
    }

    const intRows = await targetPool.query<{ credentials: string | null; encrypted_credentials: string }>(
      'SELECT credentials, encrypted_credentials FROM public.integrations'
    );
    for (const r of intRows.rows) {
      if (r.credentials) decryptWithHexKey(r.credentials, params.newEncryptionKey);
      if (r.encrypted_credentials) decryptWithHexKey(r.encrypted_credentials, params.newEncryptionKey);
    }

    const whRows = await targetPool.query<{ secret: string }>(
      'SELECT secret FROM public.webhook_endpoints'
    );
    for (const r of whRows.rows) {
      if (r.secret) decryptWithHexKey(r.secret, params.newEncryptionKey);
    }

    const adminRes = await targetPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.profiles WHERE account_role IN ('owner', 'admin')"
    );
    const userCountRes = await targetPool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM public.users'
    );

    if (params.appRole) {
      await targetPool.query(
        `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${params.appRole}";
         GRANT USAGE ON SCHEMA public TO "${params.appRole}";
         GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${params.appRole}";
         GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO "${params.appRole}";`
      );
    }

    return {
      tables: tableReports,
      auth: {
        usersMigrated: Number(userCountRes.rows[0]?.cnt ?? 0),
        resetRequiredCount,
        resetTokensIssued,
        adminCount: Number(adminRes.rows[0]?.cnt ?? 0),
      },
      credentials: {
        whatsappConfigsVerified: waRows.rows.length,
        aiConfigsVerified: aiRows.rows.length,
        integrationsVerified: intRows.rows.length,
        webhookEndpointsVerified: whRows.rows.length,
      },
    };
  } finally {
    await sourcePool.end();
    await targetPool.end();
  }
}

export async function migrateStorageAndUrls(params: {
  sourceUrl: string;
  targetUrl: string;
  legacyStorageRoot: string;
}): Promise<StorageMigrationReport> {
  const sourcePool = new Pool({ connectionString: params.sourceUrl });
  const targetPool = new Pool({ connectionString: params.targetUrl });

  try {
    const existsRes = await sourcePool.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'storage' AND table_name = 'objects'
       ) AS exists`
    );

    const missingFiles: string[] = [];
    let filesMigrated = 0;
    let totalBytes = 0;
    let checksumsVerified = 0;
    let urlsRewritten = 0;

    if (!existsRes.rows[0]?.exists) {
      return {
        objectsFound: 0,
        filesMigrated: 0,
        totalBytes: 0,
        checksumsVerified: 0,
        urlsRewritten: 0,
        missingFiles: [],
      };
    }

    const objRes = await sourcePool.query<{
      id: string;
      bucket_id: string;
      name: string;
      metadata: { mimetype?: string } | null;
    }>(`SELECT id, bucket_id, name, metadata FROM storage.objects`);

    const objectToNativeUrl = new Map<string, string>();

    for (const obj of objRes.rows) {
      const legacyPath = path.join(params.legacyStorageRoot, obj.bucket_id, obj.name);
      let bytes: Uint8Array;
      try {
        const buf = await fs.readFile(legacyPath);
        bytes = new Uint8Array(buf);
      } catch {
        missingFiles.push(`${obj.bucket_id}/${obj.name}`);
        continue;
      }

      const sourceSha = crypto.createHash('sha256').update(bytes).digest('hex');
      const accountMatch = obj.name.match(/account-([0-9a-f-]{36})/i);
      let accountId = accountMatch?.[1] ?? null;
      if (!accountId) {
        const firstAcc = await targetPool.query<{ id: string }>(
          'SELECT id FROM public.accounts ORDER BY created_at ASC LIMIT 1'
        );
        accountId = firstAcc.rows[0]?.id ?? null;
      }
      if (!accountId) {
        missingFiles.push(`${obj.bucket_id}/${obj.name} (no target account)`);
        continue;
      }

      const mimeType = obj.metadata?.mimetype || 'application/octet-stream';
      const written = await writeTenantFile({
        accountId,
        bucket: obj.bucket_id,
        originalName: path.basename(obj.name),
        mimeType,
        bytes,
      });

      const readBack = await readTenantFile({
        accountId,
        bucket: obj.bucket_id,
        storageKey: written.storageKey,
      });
      const targetSha = crypto.createHash('sha256').update(readBack).digest('hex');
      if (targetSha === sourceSha) {
        checksumsVerified++;
      }

      const fileRes = await targetPool.query<{ id: string }>(
        `INSERT INTO public.stored_files (
           account_id, bucket, storage_key, original_name, mime_type, size_bytes
         ) VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [
          accountId,
          obj.bucket_id,
          written.storageKey,
          path.basename(obj.name),
          mimeType,
          written.sizeBytes,
        ]
      );

      filesMigrated++;
      totalBytes += written.sizeBytes;
      objectToNativeUrl.set(
        `${obj.bucket_id}/${obj.name}`,
        `/api/native-storage/${fileRes.rows[0].id}`
      );
    }

    const rewriteTableColumn = async (table: string, column: string) => {
      for (const [objKey, nativeUrl] of objectToNativeUrl.entries()) {
        const pattern = `%/storage/v1/object/%/${objKey}%`;
        const res = await targetPool.query(
          `UPDATE public."${table}" SET "${column}" = $1 WHERE "${column}" LIKE $2`,
          [nativeUrl, pattern]
        );
        urlsRewritten += res.rowCount ?? 0;
      }
    };

    await rewriteTableColumn('messages', 'media_url');
    await rewriteTableColumn('message_templates', 'header_media_url');
    await rewriteTableColumn('profiles', 'avatar_url');
    await rewriteTableColumn('contacts', 'avatar_url');

    return {
      objectsFound: objRes.rows.length,
      filesMigrated,
      totalBytes,
      checksumsVerified,
      urlsRewritten,
      missingFiles,
    };
  } finally {
    await sourcePool.end();
    await targetPool.end();
  }
}
