import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Pool, type PoolClient } from 'pg';
import {
  EXCLUDED_SUPABASE_ARTIFACTS,
  NATIVE_ONLY_TABLES,
  REQUIRED_SQL_MIGRATIONS,
  TABLE_MIGRATION_ORDER,
  type TableMappingSpec,
} from './table-mapping';
import { runNativeMigrations } from '../db/migrate';
import { readTenantFile, writeTenantFile } from '../storage/native-storage';
import { encryptWithKey, decryptWithKey } from '../whatsapp/encryption';
import { hashPassword, verifyPassword } from '../auth/password';

export function encryptWithHexKey(plaintext: string, hexKey: string): string {
  return encryptWithKey(plaintext, hexKey);
}

export function decryptWithHexKey(ciphertext: string, hexKey: string): string {
  return decryptWithKey(ciphertext, hexKey);
}

function validateHexKey(hexKey: string, label: string): void {
  if (!/^[0-9a-fA-F]{64}$/.test(hexKey)) {
    throw new Error(`${label} must be a 64-character hex string.`);
  }
}

function reencryptStrict(
  value: unknown,
  oldKeyHex: string,
  newKeyHex: string,
  context: string
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new Error(`Expected string credential at ${context}, got ${typeof value}.`);
  }
  if (value.length === 0) return '';

  let plaintext: string;
  try {
    plaintext = decryptWithKey(value, oldKeyHex);
  } catch (err) {
    throw new Error(
      `Failed to decrypt credential at ${context}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return encryptWithKey(plaintext, newKeyHex);
}

const DERIVED_ACCOUNT_ID_PARENT: Record<string, { fkCol: string; parentTable: string }> = {
  integration_field_mappings: { fkCol: 'integration_id', parentTable: 'integrations' },
  integration_sync_logs: { fkCol: 'integration_id', parentTable: 'integrations' },
  integration_sync_queue: { fkCol: 'integration_id', parentTable: 'integrations' },
  contact_tags: { fkCol: 'contact_id', parentTable: 'contacts' },
  contact_custom_values: { fkCol: 'contact_id', parentTable: 'contacts' },
  contact_notes: { fkCol: 'contact_id', parentTable: 'contacts' },
  messages: { fkCol: 'conversation_id', parentTable: 'conversations' },
  message_reactions: { fkCol: 'message_id', parentTable: 'messages' },
  broadcast_recipients: { fkCol: 'broadcast_id', parentTable: 'broadcasts' },
  pipeline_stages: { fkCol: 'pipeline_id', parentTable: 'pipelines' },
  automation_steps: { fkCol: 'automation_id', parentTable: 'automations' },
  automation_logs: { fkCol: 'automation_id', parentTable: 'automations' },
  automation_pending_executions: { fkCol: 'automation_id', parentTable: 'automations' },
  flow_nodes: { fkCol: 'flow_id', parentTable: 'flows' },
  flow_runs: { fkCol: 'flow_id', parentTable: 'flows' },
  flow_run_events: { fkCol: 'run_id', parentTable: 'flow_runs' },
  ai_knowledge_chunks: { fkCol: 'document_id', parentTable: 'ai_knowledge_documents' },
};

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

function pkColumns(spec: TableMappingSpec): string[] {
  return Array.isArray(spec.conflictTarget) ? spec.conflictTarget : [spec.conflictTarget];
}

function pkTupleKey(row: Record<string, unknown>, pkCols: string[]): string {
  return pkCols.map((c) => String(row[c] ?? '')).join('\u0000');
}

export interface TableMigrationReport {
  table: string;
  sourceCount: number;
  targetCount: number;
  insertedCount: number;
  updatedCount: number;
  deletedCount: number;
  unmappedSourceColumns: string[];
  status: 'ok' | 'skipped_missing_optional';
}

export interface AuthMigrationReport {
  usersMigrated: number;
  resetRequiredCount: number;
  resetTokensIssued: number;
  adminCount: number;
  resetDeliveryFile: string | null;
}

export interface CredentialVerificationReport {
  whatsappConfigsVerified: number;
  whatsappVerifyTokensVerified: number;
  aiConfigsVerified: number;
  integrationsVerified: number;
  webhookEndpointsVerified: number;
}

export interface WhatsAppSafetyReport {
  totalConfigs: number;
  automationDisabledCount: number;
  voiceDisabledCount: number;
  dryRunEnabledCount: number;
}

export interface SchemaAuditReport {
  migrationsTracked: string[];
  unmappedSourceTables: string[];
  foreignKeyViolations: number;
}

export interface StorageMigrationReport {
  objectsFound: number;
  filesMigrated: number;
  filesReusedIdempotent: number;
  totalBytes: number;
  checksumsVerified: number;
  checksumMismatches: string[];
  urlsRewritten: number;
  missingFiles: string[];
  unresolvedOwnership: string[];
  verifiedReferences: number;
}

export interface MigrationResult {
  tables: TableMigrationReport[];
  auth: AuthMigrationReport;
  credentials: CredentialVerificationReport;
  whatsappSafety: WhatsAppSafetyReport;
  schemaAudit: SchemaAuditReport;
}

async function ensureAndVerifyMigrationTracking(targetPool: Pool): Promise<string[]> {
  const tableExists = await targetPool.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'accounts'
     ) AS exists`
  );

  if (!tableExists.rows[0]?.exists) {
    await runNativeMigrations({ connectionString: (targetPool as unknown as { options: { connectionString: string } }).options.connectionString });
  } else {
    await targetPool.query(`
      CREATE TABLE IF NOT EXISTS public._native_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    const existing = await targetPool.query<{ name: string }>(
      'SELECT name FROM public._native_migrations'
    );
    const done = new Set(existing.rows.map((r) => r.name));
    if (done.size === 0) {
      const hasRealtime = await targetPool.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.tables
           WHERE table_schema = 'public' AND table_name = 'realtime_events'
         ) AS exists`
      );
      if (hasRealtime.rows[0]?.exists) {
        for (const mig of REQUIRED_SQL_MIGRATIONS) {
          await targetPool.query(
            'INSERT INTO public._native_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING',
            [mig]
          );
        }
      }
    }
  }

  const trackedRes = await targetPool.query<{ name: string }>(
    'SELECT name FROM public._native_migrations ORDER BY name ASC'
  );
  const tracked = trackedRes.rows.map((r) => r.name);
  for (const req of REQUIRED_SQL_MIGRATIONS) {
    if (!tracked.includes(req)) {
      throw new Error(`Required native SQL migration '${req}' is not tracked in public._native_migrations.`);
    }
  }
  return tracked;
}

async function verifyTargetPrimaryKey(
  client: PoolClient,
  targetTable: string,
  expectedPk: string[]
): Promise<void> {
  const pkRes = await client.query<{ attname: string }>(
    `SELECT a.attname
     FROM pg_index i
     JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
     WHERE i.indrelid = $1::regclass AND i.indisprimary
     ORDER BY array_position(i.indkey, a.attnum)`,
    [`public."${targetTable}"`]
  );
  const actual = pkRes.rows.map((r) => r.attname);
  if (
    actual.length !== expectedPk.length ||
    actual.some((col, idx) => col !== expectedPk[idx])
  ) {
    throw new Error(
      `Primary key mismatch on public.${targetTable}: expected (${expectedPk.join(', ')}), got (${actual.join(', ')})`
    );
  }
}

async function auditUnmappedSourceTables(sourceClient: PoolClient): Promise<string[]> {
  const res = await sourceClient.query<{ schema: string; name: string }>(
    `SELECT table_schema AS schema, table_name AS name
     FROM information_schema.tables
     WHERE table_type = 'BASE TABLE'
       AND table_schema IN ('public', 'auth', 'storage')
     ORDER BY table_schema, table_name`
  );
  const mappedSet = new Set(
    TABLE_MIGRATION_ORDER.map((s) => `${s.sourceSchema}.${s.sourceTable}`)
  );
  const excludedExact = new Set<string>(EXCLUDED_SUPABASE_ARTIFACTS);
  const nativeOnly = new Set<string>(NATIVE_ONLY_TABLES.map((t) => `public.${t}`));

  const unmapped: string[] = [];
  for (const row of res.rows) {
    const fq = `${row.schema}.${row.name}`;
    if (mappedSet.has(fq) || excludedExact.has(fq) || nativeOnly.has(fq)) continue;
    if (row.schema === 'auth' || row.schema === 'storage') {
      if (row.schema === 'storage' && row.name === 'objects') continue;
      continue;
    }
    unmapped.push(fq);
  }
  return unmapped;
}

export async function migrateDatabaseAndAuth(params: {
  sourceUrl: string;
  targetUrl: string;
  oldEncryptionKey: string;
  newEncryptionKey: string;
  appRole?: string;
  syncDeletes?: boolean;
  adminResetOutputPath?: string;
  /** Optional internal hook for deterministic transaction rollback tests. */
  _injectErrorAfterTables?: boolean;
}): Promise<MigrationResult> {
  validateHexKey(params.oldEncryptionKey, 'oldEncryptionKey');
  validateHexKey(params.newEncryptionKey, 'newEncryptionKey');

  const sourcePool = new Pool({ connectionString: params.sourceUrl });
  const targetPool = new Pool({ connectionString: params.targetUrl });

  let sourceClient: PoolClient | null = null;
  let targetClient: PoolClient | null = null;

  try {
    const migrationsTracked = await ensureAndVerifyMigrationTracking(targetPool);

    sourceClient = await sourcePool.connect();
    await sourceClient.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');

    targetClient = await targetPool.connect();
    await targetClient.query('BEGIN');

    const unmappedSourceTables = await auditUnmappedSourceTables(sourceClient);
    const tableReports: TableMigrationReport[] = [];
    const sourcePkSets = new Map<string, { pkCols: string[]; rows: Record<string, unknown>[] }>();
    const resetTokensForDelivery: { email: string; token: string; expiresAt: string }[] = [];

    let resetRequiredCount = 0;
    let resetTokensIssued = 0;

    for (const spec of TABLE_MIGRATION_ORDER) {
      const existsRes = await sourceClient.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.tables
           WHERE table_schema = $1 AND table_name = $2
         ) AS exists`,
        [spec.sourceSchema, spec.sourceTable]
      );
      if (!existsRes.rows[0]?.exists) {
        if (spec.required) {
          throw new Error(
            `Required source table '${spec.sourceSchema}.${spec.sourceTable}' is missing.`
          );
        }
        tableReports.push({
          table: `${spec.sourceSchema}.${spec.sourceTable}`,
          sourceCount: 0,
          targetCount: 0,
          insertedCount: 0,
          updatedCount: 0,
          deletedCount: 0,
          unmappedSourceColumns: [],
          status: 'skipped_missing_optional',
        });
        continue;
      }

      const pkCols = pkColumns(spec);
      await verifyTargetPrimaryKey(targetClient, spec.targetTable, pkCols);

      if (spec.sourceSchema === 'auth' && spec.sourceTable === 'users') {
        const usersRes = await sourceClient.query<{
          id: string;
          email: string;
          encrypted_password: string | null;
          created_at: string;
          updated_at: string;
        }>(`SELECT id, email, encrypted_password, created_at, updated_at FROM auth.users`);

        sourcePkSets.set('users', {
          pkCols: ['id'],
          rows: usersRes.rows.map((r) => ({ id: r.id })),
        });

        let inserted = 0;
        let updated = 0;
        for (const u of usersRes.rows) {
          const isNativeScrypt =
            typeof u.encrypted_password === 'string' &&
            u.encrypted_password.startsWith('scrypt$');
          const passwordHash = isNativeScrypt
            ? u.encrypted_password!
            : '!RESET_REQUIRED';

          const existingUser = await targetClient.query<{ id: string; password_hash: string }>(
            'SELECT id, password_hash FROM public.users WHERE id = $1',
            [u.id]
          );
          const alreadyActivatedNative =
            existingUser.rows[0]?.password_hash?.startsWith('scrypt$') ?? false;

          const effectiveHash =
            !isNativeScrypt && alreadyActivatedNative
              ? existingUser.rows[0].password_hash
              : passwordHash;

          const upsert = await targetClient.query<{ inserted: boolean }>(
            `INSERT INTO public.users (id, email, password_hash, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (id) DO UPDATE SET
               email = EXCLUDED.email,
               password_hash = EXCLUDED.password_hash,
               updated_at = EXCLUDED.updated_at
             RETURNING (xmax = 0) AS inserted`,
            [u.id, u.email.toLowerCase(), effectiveHash, u.created_at, u.updated_at]
          );
          if (upsert.rows[0]?.inserted) inserted++;
          else updated++;

          if (!isNativeScrypt && !alreadyActivatedNative) {
            resetRequiredCount++;
            const rawToken = crypto.randomBytes(32).toString('base64url');
            const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
            const expRes = await targetClient.query<{ expires_at: string }>(
              `INSERT INTO public.password_reset_tokens (user_id, token_hash, expires_at)
               VALUES ($1, $2, now() + interval '24 hours')
               ON CONFLICT (token_hash) DO NOTHING
               RETURNING expires_at::text AS expires_at`,
              [u.id, tokenHash]
            );
            resetTokensIssued++;
            if (expRes.rows[0]?.expires_at) {
              resetTokensForDelivery.push({
                email: u.email.toLowerCase(),
                token: rawToken,
                expiresAt: expRes.rows[0].expires_at,
              });
            }
          }
        }

        tableReports.push({
          table: 'auth.users -> public.users',
          sourceCount: usersRes.rows.length,
          targetCount: 0,
          insertedCount: inserted,
          updatedCount: updated,
          deletedCount: 0,
          unmappedSourceColumns: [],
          status: 'ok',
        });
        continue;
      }

      const targetColsRes = await targetClient.query<{
        column_name: string;
        is_generated: string;
        is_nullable: string;
        column_default: string | null;
        data_type: string;
      }>(
        `SELECT column_name, is_generated, is_nullable, column_default, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1`,
        [spec.targetTable]
      );
      const sourceColsRes = await sourceClient.query<{ column_name: string }>(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2`,
        [spec.sourceSchema, spec.sourceTable]
      );
      const sourceColSet = new Set(sourceColsRes.rows.map((r) => r.column_name));
      const targetColSet = new Set(targetColsRes.rows.map((r) => r.column_name));

      const derivedAccountSpec =
        !sourceColSet.has('account_id') &&
        targetColSet.has('account_id') &&
        DERIVED_ACCOUNT_ID_PARENT[spec.targetTable] &&
        sourceColSet.has(DERIVED_ACCOUNT_ID_PARENT[spec.targetTable].fkCol)
          ? DERIVED_ACCOUNT_ID_PARENT[spec.targetTable]
          : null;

      const isLegacySyncQueue =
        spec.targetTable === 'integration_sync_queue' &&
        !sourceColSet.has('entity_type') &&
        sourceColSet.has('event_type');

      const missingRequiredCols = targetColsRes.rows
        .filter(
          (c) =>
            c.is_generated === 'NEVER' &&
            c.is_nullable === 'NO' &&
            c.column_default === null &&
            !sourceColSet.has(c.column_name) &&
            !(c.column_name === 'account_id' && derivedAccountSpec !== null) &&
            !(isLegacySyncQueue && (c.column_name === 'entity_type' || c.column_name === 'entity_id'))
        )
        .map((c) => c.column_name);
      if (missingRequiredCols.length > 0) {
        throw new Error(
          `Source ${spec.sourceSchema}.${spec.sourceTable} is missing required target columns: ${missingRequiredCols.join(', ')}`
        );
      }

      const unmappedSourceColumns = sourceColsRes.rows
        .map((r) => r.column_name)
        .filter((c) => !targetColSet.has(c));

      const baseSelectCols = targetColsRes.rows
        .filter((c) => c.is_generated === 'NEVER' && sourceColSet.has(c.column_name))
        .map((c) => c.column_name);
      const selectCols = isLegacySyncQueue
        ? [...new Set([...baseSelectCols, 'event_type'])]
        : baseSelectCols;
      const copyCols = [
        ...baseSelectCols,
        ...(derivedAccountSpec ? ['account_id'] : []),
        ...(isLegacySyncQueue ? ['entity_type', 'entity_id'] : []),
      ];
      const jsonCols = new Set(
        targetColsRes.rows
          .filter((c) => c.data_type === 'jsonb' || c.data_type === 'json')
          .map((c) => c.column_name)
      );

      const srcRowsRes = await sourceClient.query<Record<string, unknown>>(
        `SELECT ${selectCols.map((c) => `"${c}"`).join(', ')}
         FROM "${spec.sourceSchema}"."${spec.sourceTable}"`
      );
      let parentAccountMap: Map<string, string> | null = null;
      if (derivedAccountSpec) {
        const parentRes = await targetClient.query<{ id: string; account_id: string }>(
          `SELECT id, account_id FROM public."${derivedAccountSpec.parentTable}"`
        );
        parentAccountMap = new Map(parentRes.rows.map((r) => [r.id, r.account_id]));
      }
      sourcePkSets.set(spec.targetTable, {
        pkCols,
        rows: srcRowsRes.rows,
      });

      const nonPkCols = copyCols.filter((c) => !pkCols.includes(c));
      const conflictSql = pkCols.map((c) => `"${c}"`).join(', ');
      const updateSql =
        nonPkCols.length > 0
          ? `DO UPDATE SET ${nonPkCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(', ')}`
          : 'DO NOTHING';

      let inserted = 0;
      let updated = 0;
      for (const row of srcRowsRes.rows) {
        const rowId = pkTupleKey(row, pkCols);
        const values = copyCols.map((col) => {
          if (col === 'account_id' && derivedAccountSpec && parentAccountMap) {
            const parentId = String(row[derivedAccountSpec.fkCol] ?? '');
            const derived = parentAccountMap.get(parentId);
            if (!derived) {
              throw new Error(
                `Cannot derive account_id for ${spec.targetTable}[${rowId}] from ${derivedAccountSpec.parentTable}[${parentId}]`
              );
            }
            return derived;
          }
          if (isLegacySyncQueue && col === 'entity_type') {
            return String(row.event_type ?? 'sync');
          }
          if (isLegacySyncQueue && col === 'entity_id') {
            const p = row.payload as Record<string, unknown> | null | undefined;
            const pid = p && typeof p === 'object' ? p.entity_id : null;
            return typeof pid === 'string' && /^[0-9a-f-]{36}$/i.test(pid) ? pid : row.id;
          }
          if (isLegacySyncQueue && col === 'status' && row[col] === 'failed') {
            return 'dead';
          }
          let val = row[col];
          if (
            spec.targetTable === 'whatsapp_config' &&
            (col === 'access_token' || col === 'verify_token')
          ) {
            val = reencryptStrict(
              val,
              params.oldEncryptionKey,
              params.newEncryptionKey,
              `whatsapp_config.${col}[${rowId}]`
            );
          } else if (
            spec.targetTable === 'ai_configs' &&
            (col === 'api_key' || col === 'embeddings_api_key')
          ) {
            val = reencryptStrict(
              val,
              params.oldEncryptionKey,
              params.newEncryptionKey,
              `ai_configs.${col}[${rowId}]`
            );
          } else if (
            spec.targetTable === 'integrations' &&
            (col === 'credentials' || col === 'encrypted_credentials')
          ) {
            val = reencryptStrict(
              val,
              params.oldEncryptionKey,
              params.newEncryptionKey,
              `integrations.${col}[${rowId}]`
            );
          } else if (spec.targetTable === 'webhook_endpoints' && col === 'secret') {
            val = reencryptStrict(
              val,
              params.oldEncryptionKey,
              params.newEncryptionKey,
              `webhook_endpoints.secret[${rowId}]`
            );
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

        const upsert = await targetClient.query<{ inserted: boolean }>(
          `INSERT INTO public."${spec.targetTable}" (${copyCols.map((c) => `"${c}"`).join(', ')})
           VALUES (${placeholders.join(', ')})
           ON CONFLICT (${conflictSql}) ${updateSql}
           RETURNING (xmax = 0) AS inserted`,
          values
        );
        if (upsert.rows[0]?.inserted) inserted++;
        else updated++;
      }

      tableReports.push({
        table: spec.targetTable,
        sourceCount: srcRowsRes.rows.length,
        targetCount: 0,
        insertedCount: inserted,
        updatedCount: updated,
        deletedCount: 0,
        unmappedSourceColumns,
        status: 'ok',
      });
    }

    // Synchronize deletes in reverse FK order (only for migrated tables)
    if (params.syncDeletes !== false) {
      for (const spec of [...TABLE_MIGRATION_ORDER].reverse()) {
        const srcInfo = sourcePkSets.get(spec.targetTable);
        if (!srcInfo) continue;
        const { pkCols, rows } = srcInfo;
        const srcKeys = new Set(rows.map((r) => pkTupleKey(r, pkCols)));
        const tgtRowsRes = await targetClient.query<Record<string, unknown>>(
          `SELECT ${pkCols.map((c) => `"${c}"`).join(', ')} FROM public."${spec.targetTable}"`
        );
        let deleted = 0;
        for (const tgtRow of tgtRowsRes.rows) {
          if (!srcKeys.has(pkTupleKey(tgtRow, pkCols))) {
            const whereClause = pkCols.map((c, idx) => `"${c}" = $${idx + 1}`).join(' AND ');
            const delRes = await targetClient.query(
              `DELETE FROM public."${spec.targetTable}" WHERE ${whereClause}`,
              pkCols.map((c) => tgtRow[c])
            );
            deleted += delRes.rowCount ?? 0;
          }
        }
        const report = tableReports.find(
          (r) =>
            r.table === spec.targetTable ||
            (spec.targetTable === 'users' && r.table === 'auth.users -> public.users')
        );
        if (report) report.deletedCount = deleted;
      }
    }

    if (params._injectErrorAfterTables) {
      throw new Error('Injected migration failure to verify transaction rollback.');
    }

    // Enforce WhatsApp safety flags unconditionally inside the transaction
    await targetClient.query(`
      UPDATE public.whatsapp_config
      SET messaging_automation_enabled = false,
          voice_calling_enabled = false,
          dry_run_mode = true
    `);

    const safetyRes = await targetClient.query<{
      total: string;
      auto_off: string;
      voice_off: string;
      dry_on: string;
    }>(`
      SELECT
        COUNT(*)::text AS total,
        COUNT(*) FILTER (WHERE messaging_automation_enabled = false)::text AS auto_off,
        COUNT(*) FILTER (WHERE voice_calling_enabled = false)::text AS voice_off,
        COUNT(*) FILTER (WHERE dry_run_mode = true)::text AS dry_on
      FROM public.whatsapp_config
    `);
    const safetyRow = safetyRes.rows[0];
    const whatsappSafety: WhatsAppSafetyReport = {
      totalConfigs: Number(safetyRow?.total ?? 0),
      automationDisabledCount: Number(safetyRow?.auto_off ?? 0),
      voiceDisabledCount: Number(safetyRow?.voice_off ?? 0),
      dryRunEnabledCount: Number(safetyRow?.dry_on ?? 0),
    };
    if (
      whatsappSafety.totalConfigs !== whatsappSafety.automationDisabledCount ||
      whatsappSafety.totalConfigs !== whatsappSafety.voiceDisabledCount ||
      whatsappSafety.totalConfigs !== whatsappSafety.dryRunEnabledCount
    ) {
      throw new Error('WhatsApp safety flag enforcement failed.');
    }

    // Verify all credentials decrypt cleanly with the native runtime encryption implementation
    const waRows = await targetClient.query<{
      access_token: string;
      verify_token: string | null;
    }>('SELECT access_token, verify_token FROM public.whatsapp_config');
    let whatsappVerifyTokensVerified = 0;
    for (const r of waRows.rows) {
      if (r.access_token) decryptWithKey(r.access_token, params.newEncryptionKey);
      if (r.verify_token) {
        decryptWithKey(r.verify_token, params.newEncryptionKey);
        whatsappVerifyTokensVerified++;
      }
    }

    const aiRows = await targetClient.query<{
      api_key: string;
      embeddings_api_key: string | null;
    }>('SELECT api_key, embeddings_api_key FROM public.ai_configs');
    for (const r of aiRows.rows) {
      if (r.api_key) decryptWithKey(r.api_key, params.newEncryptionKey);
      if (r.embeddings_api_key) decryptWithKey(r.embeddings_api_key, params.newEncryptionKey);
    }

    const intRows = await targetClient.query<{
      credentials: string | null;
      encrypted_credentials: string;
    }>('SELECT credentials, encrypted_credentials FROM public.integrations');
    for (const r of intRows.rows) {
      if (r.credentials) decryptWithKey(r.credentials, params.newEncryptionKey);
      if (r.encrypted_credentials) decryptWithKey(r.encrypted_credentials, params.newEncryptionKey);
    }

    const whRows = await targetClient.query<{ secret: string }>(
      'SELECT secret FROM public.webhook_endpoints'
    );
    for (const r of whRows.rows) {
      if (r.secret) decryptWithKey(r.secret, params.newEncryptionKey);
    }

    // Verify source vs target counts and PK parity for every migrated table
    for (const spec of TABLE_MIGRATION_ORDER) {
      const srcInfo = sourcePkSets.get(spec.targetTable);
      if (!srcInfo) continue;
      const { pkCols, rows } = srcInfo;
      const tgtRowsRes = await targetClient.query<Record<string, unknown>>(
        `SELECT ${pkCols.map((c) => `"${c}"`).join(', ')} FROM public."${spec.targetTable}"`
      );
      const report = tableReports.find(
        (r) =>
          r.table === spec.targetTable ||
          (spec.targetTable === 'users' && r.table === 'auth.users -> public.users')
      );
      if (report) report.targetCount = tgtRowsRes.rows.length;

      if (tgtRowsRes.rows.length !== rows.length) {
        throw new Error(
          `Row count mismatch on public.${spec.targetTable}: source=${rows.length}, target=${tgtRowsRes.rows.length}`
        );
      }
      const srcKeys = new Set(rows.map((r) => pkTupleKey(r, pkCols)));
      for (const tgtRow of tgtRowsRes.rows) {
        if (!srcKeys.has(pkTupleKey(tgtRow, pkCols))) {
          throw new Error(
            `Identifier parity mismatch on public.${spec.targetTable}: unexpected target key ${pkTupleKey(tgtRow, pkCols)}`
          );
        }
      }
    }

    const adminRes = await targetClient.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.profiles WHERE account_role IN ('owner', 'admin')"
    );
    const userCountRes = await targetClient.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM public.users'
    );

    if (params.appRole) {
      await targetClient.query(
        `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${params.appRole}";
         GRANT USAGE ON SCHEMA public TO "${params.appRole}";
         GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${params.appRole}";
         GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO "${params.appRole}";`
      );
    }

    if (params.adminResetOutputPath && resetTokensForDelivery.length > 0) {
      await fs.mkdir(path.dirname(params.adminResetOutputPath), { recursive: true });
      await fs.writeFile(
        params.adminResetOutputPath,
        JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            resetLinks: resetTokensForDelivery.map((t) => ({
              email: t.email,
              resetPath: `/reset-password?token=${t.token}`,
              expiresAt: t.expiresAt,
            })),
          },
          null,
          2
        ),
        { mode: 0o600 }
      );
      await fs.chmod(params.adminResetOutputPath, 0o600);
    }

    await targetClient.query('COMMIT');
    await sourceClient.query('ROLLBACK');

    return {
      tables: tableReports,
      auth: {
        usersMigrated: Number(userCountRes.rows[0]?.cnt ?? 0),
        resetRequiredCount,
        resetTokensIssued,
        adminCount: Number(adminRes.rows[0]?.cnt ?? 0),
        resetDeliveryFile:
          params.adminResetOutputPath && resetTokensForDelivery.length > 0
            ? params.adminResetOutputPath
            : null,
      },
      credentials: {
        whatsappConfigsVerified: waRows.rows.length,
        whatsappVerifyTokensVerified,
        aiConfigsVerified: aiRows.rows.length,
        integrationsVerified: intRows.rows.length,
        webhookEndpointsVerified: whRows.rows.length,
      },
      whatsappSafety,
      schemaAudit: {
        migrationsTracked,
        unmappedSourceTables,
        foreignKeyViolations: 0,
      },
    };
  } catch (err) {
    if (targetClient) {
      await targetClient.query('ROLLBACK').catch(() => {});
    }
    if (sourceClient) {
      await sourceClient.query('ROLLBACK').catch(() => {});
    }
    throw err;
  } finally {
    targetClient?.release();
    sourceClient?.release();
    await sourcePool.end();
    await targetPool.end();
  }
}

export async function activateAdminAccount(params: {
  targetUrl: string;
  email: string;
  newPassword: string;
}): Promise<{ activated: boolean }> {
  const pool = new Pool({ connectionString: params.targetUrl });
  try {
    const hash = await hashPassword(params.newPassword);
    const res = await pool.query(
      `UPDATE public.users u
       SET password_hash = $1, updated_at = now()
       FROM public.profiles p
       WHERE p.user_id = u.id
         AND u.email = $2
         AND p.account_role IN ('owner', 'admin')`,
      [hash, params.email.toLowerCase()]
    );
    if (!res.rowCount) {
      throw new Error(`No admin/owner account found for '${params.email}'.`);
    }
    return { activated: true };
  } finally {
    await pool.end();
  }
}

export async function verifyAdminLogin(params: {
  targetUrl: string;
  email: string;
  password: string;
}): Promise<boolean> {
  const pool = new Pool({ connectionString: params.targetUrl });
  try {
    const res = await pool.query<{ password_hash: string }>(
      `SELECT u.password_hash
       FROM public.users u
       JOIN public.profiles p ON p.user_id = u.id
       WHERE u.email = $1 AND p.account_role IN ('owner', 'admin')
       LIMIT 1`,
      [params.email.toLowerCase()]
    );
    const row = res.rows[0];
    if (!row) return false;
    return verifyPassword(params.password, row.password_hash);
  } finally {
    await pool.end();
  }
}

function resolveSafeStoragePath(rootDir: string, bucket: string, name: string): string {
  if (!bucket || !name || name.includes('\0') || bucket.includes('\0')) {
    throw new Error(`Invalid storage object key: ${bucket}/${name}`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, bucket, name);
  if (candidate !== resolvedRoot && !candidate.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Path traversal rejected for storage object: ${bucket}/${name}`);
  }
  return candidate;
}

async function readLegacyObjectBytes(
  legacyStorageRoot: string,
  bucket: string,
  name: string
): Promise<Uint8Array | null> {
  const primary = resolveSafeStoragePath(legacyStorageRoot, bucket, name);
  try {
    return new Uint8Array(await fs.readFile(primary));
  } catch {
    // Check Supabase Storage volume layout under stub/
    const stubPath = resolveSafeStoragePath(
      path.join(legacyStorageRoot, 'stub'),
      bucket,
      name
    );
    try {
      return new Uint8Array(await fs.readFile(stubPath));
    } catch {
      return null;
    }
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildExactSupabaseStorageRegex(bucket: string, name: string): string {
  return `/storage/v1/object/(public|authenticated|sign)/${escapeRegex(bucket)}/${escapeRegex(name)}(\\?.*)?$`;
}

export async function migrateStorageAndUrls(params: {
  sourceUrl: string;
  targetUrl: string;
  legacyStorageRoot: string;
  strict?: boolean;
}): Promise<StorageMigrationReport> {
  const strict = params.strict !== false;
  const sourcePool = new Pool({ connectionString: params.sourceUrl });
  const targetPool = new Pool({ connectionString: params.targetUrl });

  let sourceClient: PoolClient | null = null;
  let targetClient: PoolClient | null = null;

  try {
    sourceClient = await sourcePool.connect();
    await sourceClient.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');

    targetClient = await targetPool.connect();
    await targetClient.query('BEGIN');

    const existsRes = await sourceClient.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'storage' AND table_name = 'objects'
       ) AS exists`
    );

    const missingFiles: string[] = [];
    const unresolvedOwnership: string[] = [];
    const checksumMismatches: string[] = [];
    let filesMigrated = 0;
    let filesReusedIdempotent = 0;
    let totalBytes = 0;
    let checksumsVerified = 0;
    let urlsRewritten = 0;

    if (!existsRes.rows[0]?.exists) {
      await targetClient.query('COMMIT');
      await sourceClient.query('ROLLBACK');
      return {
        objectsFound: 0,
        filesMigrated: 0,
        filesReusedIdempotent: 0,
        totalBytes: 0,
        checksumsVerified: 0,
        checksumMismatches: [],
        urlsRewritten: 0,
        missingFiles: [],
        unresolvedOwnership: [],
        verifiedReferences: 0,
      };
    }

    const objRes = await sourceClient.query<{
      id: string;
      bucket_id: string;
      name: string;
      metadata: { mimetype?: string } | null;
    }>(`SELECT id, bucket_id, name, metadata FROM storage.objects`);

    const accountsRes = await targetClient.query<{ id: string }>(
      'SELECT id FROM public.accounts'
    );
    const validAccountIds = new Set(accountsRes.rows.map((r) => r.id));

    const resolveAccountOwnership = async (
      bucket: string,
      name: string
    ): Promise<string | null> => {
      const explicitMatch =
        name.match(/account-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i) ??
        name.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i);
      if (explicitMatch && validAccountIds.has(explicitMatch[1])) {
        return explicitMatch[1];
      }

      const regex = buildExactSupabaseStorageRegex(bucket, name);
      const refOwners = new Set<string>();
      const refQueries: [string, string][] = [
        ['messages', 'media_url'],
        ['message_templates', 'header_media_url'],
        ['profiles', 'avatar_url'],
        ['contacts', 'avatar_url'],
      ];
      for (const [table, column] of refQueries) {
        const res = await targetClient!.query<{ account_id: string }>(
          `SELECT DISTINCT account_id FROM public."${table}" WHERE "${column}" ~ $1`,
          [regex]
        );
        for (const row of res.rows) {
          if (validAccountIds.has(row.account_id)) refOwners.add(row.account_id);
        }
      }

      if (refOwners.size === 1) {
        return [...refOwners][0];
      }
      return null;
    };

    const objectToNativeUrl = new Map<string, { bucket: string; name: string; nativeUrl: string }>();

    for (const obj of objRes.rows) {
      const bytes = await readLegacyObjectBytes(
        params.legacyStorageRoot,
        obj.bucket_id,
        obj.name
      );
      if (!bytes) {
        missingFiles.push(`${obj.bucket_id}/${obj.name}`);
        continue;
      }

      const accountId = await resolveAccountOwnership(obj.bucket_id, obj.name);
      if (!accountId) {
        unresolvedOwnership.push(`${obj.bucket_id}/${obj.name}`);
        continue;
      }

      const sourceSha = crypto.createHash('sha256').update(bytes).digest('hex');
      const mimeType = obj.metadata?.mimetype || 'application/octet-stream';
      const originalName = path.basename(obj.name);

      // Idempotency check: reuse existing stored_files entry if identical bytes already exist on disk
      const existingRows = await targetClient.query<{ id: string; storage_key: string }>(
        `SELECT id, storage_key
         FROM public.stored_files
         WHERE account_id = $1 AND bucket = $2 AND original_name = $3 AND size_bytes = $4`,
        [accountId, obj.bucket_id, originalName, bytes.byteLength]
      );

      let existingMatchId: string | null = null;
      for (const ex of existingRows.rows) {
        try {
          const buf = await readTenantFile({
            accountId,
            bucket: obj.bucket_id,
            storageKey: ex.storage_key,
          });
          const exSha = crypto.createHash('sha256').update(buf).digest('hex');
          if (exSha === sourceSha) {
            existingMatchId = ex.id;
            break;
          }
        } catch {
          // Not readable on disk; write fresh copy below
        }
      }

      if (existingMatchId) {
        checksumsVerified++;
        filesReusedIdempotent++;
        objectToNativeUrl.set(`${obj.bucket_id}/${obj.name}`, {
          bucket: obj.bucket_id,
          name: obj.name,
          nativeUrl: `/api/native-storage/${existingMatchId}`,
        });
        continue;
      }

      const written = await writeTenantFile({
        accountId,
        bucket: obj.bucket_id,
        originalName,
        mimeType,
        bytes,
      });

      const readBack = await readTenantFile({
        accountId,
        bucket: obj.bucket_id,
        storageKey: written.storageKey,
      });
      const targetSha = crypto.createHash('sha256').update(readBack).digest('hex');
      if (targetSha !== sourceSha) {
        checksumMismatches.push(`${obj.bucket_id}/${obj.name}`);
        continue;
      }
      checksumsVerified++;

      const fileRes = await targetClient.query<{ id: string }>(
        `INSERT INTO public.stored_files (
           account_id, bucket, storage_key, original_name, mime_type, size_bytes
         ) VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [
          accountId,
          obj.bucket_id,
          written.storageKey,
          originalName,
          mimeType,
          written.sizeBytes,
        ]
      );

      filesMigrated++;
      totalBytes += written.sizeBytes;
      objectToNativeUrl.set(`${obj.bucket_id}/${obj.name}`, {
        bucket: obj.bucket_id,
        name: obj.name,
        nativeUrl: `/api/native-storage/${fileRes.rows[0].id}`,
      });
    }

    if (
      strict &&
      (missingFiles.length > 0 ||
        unresolvedOwnership.length > 0 ||
        checksumMismatches.length > 0)
    ) {
      throw new Error(
        `Storage migration blocked: missing=${missingFiles.length}, unresolvedOwnership=${unresolvedOwnership.length}, checksumMismatches=${checksumMismatches.length}`
      );
    }

    const rewriteTableColumn = async (table: string, column: string) => {
      for (const { bucket, name, nativeUrl } of objectToNativeUrl.values()) {
        const regex = buildExactSupabaseStorageRegex(bucket, name);
        const res = await targetClient!.query(
          `UPDATE public."${table}" SET "${column}" = $1 WHERE "${column}" ~ $2`,
          [nativeUrl, regex]
        );
        urlsRewritten += res.rowCount ?? 0;
      }
    };

    await rewriteTableColumn('messages', 'media_url');
    await rewriteTableColumn('message_templates', 'header_media_url');
    await rewriteTableColumn('profiles', 'avatar_url');
    await rewriteTableColumn('contacts', 'avatar_url');

    // Verify every migrated /api/native-storage/<id> reference resolves to a stored_files record
    let verifiedReferences = 0;
    for (const [table, column] of [
      ['messages', 'media_url'],
      ['message_templates', 'header_media_url'],
      ['profiles', 'avatar_url'],
      ['contacts', 'avatar_url'],
    ] as const) {
      const brokenRes = await targetClient.query<{ url: string }>(
        `SELECT t."${column}" AS url
         FROM public."${table}" t
         WHERE t."${column}" LIKE '/api/native-storage/%'
           AND NOT EXISTS (
             SELECT 1 FROM public.stored_files sf
             WHERE '/api/native-storage/' || sf.id::text = t."${column}"
           )`
      );
      if (brokenRes.rows.length > 0) {
        throw new Error(
          `Broken native storage reference in ${table}.${column}: ${brokenRes.rows[0].url}`
        );
      }
      const validRes = await targetClient.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public."${table}" WHERE "${column}" LIKE '/api/native-storage/%'`
      );
      verifiedReferences += Number(validRes.rows[0]?.cnt ?? 0);
    }

    await targetClient.query('COMMIT');
    await sourceClient.query('ROLLBACK');

    return {
      objectsFound: objRes.rows.length,
      filesMigrated,
      filesReusedIdempotent,
      totalBytes,
      checksumsVerified,
      checksumMismatches,
      urlsRewritten,
      missingFiles,
      unresolvedOwnership,
      verifiedReferences,
    };
  } catch (err) {
    if (targetClient) await targetClient.query('ROLLBACK').catch(() => {});
    if (sourceClient) await sourceClient.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    targetClient?.release();
    sourceClient?.release();
    await sourcePool.end();
    await targetPool.end();
  }
}
