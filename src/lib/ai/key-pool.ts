import { randomUUID } from 'node:crypto';
import { runServiceQuery } from '@/lib/db/tenant-query';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import type { AiProvider } from './types';

export type AiTaskTag = 'all' | 'routing' | 'replies' | 'outreach';

export interface SafeAiPoolKey {
  id: string;
  accountId: string;
  label: string;
  provider: AiProvider;
  model: string;
  baseUrl: string | null;
  taskTag: AiTaskTag;
  priority: number;
  isActive: boolean;
  hasApiKey: boolean;
  lastUsedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DecryptedAiPoolKey extends SafeAiPoolKey {
  apiKey: string;
}

interface PoolRow {
  id: string;
  account_id: string;
  label: string;
  provider: AiProvider;
  model: string;
  base_url: string | null;
  api_key_enc: string;
  task_tag: AiTaskTag;
  priority: number;
  is_active: boolean;
  last_used_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

let schemaEnsured = false;

export async function ensureAiKeyPoolSchema(): Promise<void> {
  if (schemaEnsured) return;
  try {
    const check = await runServiceQuery<{ tbl: string | null }>(
      'worker',
      `SELECT to_regclass('public.ai_api_key_pool')::text AS tbl`
    );
    if (check.rows[0]?.tbl) {
      schemaEnsured = true;
      return;
    }
  } catch {
    // Fall through to CREATE TABLE attempt
  }

  await runServiceQuery(
    'worker',
    `CREATE TABLE IF NOT EXISTS public.ai_api_key_pool (
       id UUID PRIMARY KEY,
       account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
       label TEXT NOT NULL,
       provider TEXT NOT NULL DEFAULT 'openai_compatible',
       model TEXT NOT NULL,
       base_url TEXT,
       api_key_enc TEXT NOT NULL,
       task_tag TEXT NOT NULL DEFAULT 'all',
       priority INTEGER NOT NULL DEFAULT 10,
       is_active BOOLEAN NOT NULL DEFAULT true,
       last_used_at TIMESTAMPTZ,
       last_error TEXT,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     );
     CREATE INDEX IF NOT EXISTS idx_ai_api_key_pool_account
       ON public.ai_api_key_pool (account_id, is_active, priority ASC);`
  );
  schemaEnsured = true;
}

function toSafe(row: PoolRow): SafeAiPoolKey {
  return {
    id: row.id,
    accountId: row.account_id,
    label: row.label,
    provider: row.provider,
    model: row.model,
    baseUrl: row.base_url,
    taskTag: row.task_tag,
    priority: Number(row.priority ?? 10),
    isActive: Boolean(row.is_active),
    hasApiKey: Boolean(row.api_key_enc),
    lastUsedAt: row.last_used_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listAiPoolKeys(accountId: string): Promise<SafeAiPoolKey[]> {
  try {
    await ensureAiKeyPoolSchema();
    const { rows } = await runServiceQuery<PoolRow & Record<string, unknown>>(
      'worker',
      `SELECT * FROM public.ai_api_key_pool
       WHERE account_id = $1
       ORDER BY priority ASC, created_at ASC`,
      [accountId]
    );
    return rows.map(toSafe);
  } catch {
    return [];
  }
}

export async function resolveAiPoolKeysForTask(
  accountId: string,
  task?: Exclude<AiTaskTag, 'all'>
): Promise<DecryptedAiPoolKey[]> {
  try {
    await ensureAiKeyPoolSchema();
    const { rows } = await runServiceQuery<PoolRow & Record<string, unknown>>(
      'worker',
      `SELECT * FROM public.ai_api_key_pool
       WHERE account_id = $1
         AND is_active = true
         AND (task_tag = $2 OR task_tag = 'all')
       ORDER BY
         CASE WHEN task_tag = $2 THEN 0 ELSE 1 END,
         priority ASC,
         created_at ASC`,
      [accountId, task ?? 'all']
    );
    const out: DecryptedAiPoolKey[] = [];
    for (const r of rows) {
      try {
        out.push({ ...toSafe(r), apiKey: decrypt(r.api_key_enc) });
      } catch {
        // Skip undecryptable entries gracefully
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function createAiPoolKey(
  accountId: string,
  input: {
    label: string;
    provider: AiProvider;
    model: string;
    baseUrl?: string | null;
    apiKey: string;
    taskTag?: AiTaskTag;
    priority?: number;
    isActive?: boolean;
  }
): Promise<SafeAiPoolKey> {
  await ensureAiKeyPoolSchema();
  const id = randomUUID();
  const taskTag: AiTaskTag =
    input.taskTag === 'routing' ||
    input.taskTag === 'replies' ||
    input.taskTag === 'outreach'
      ? input.taskTag
      : 'all';
  const apiKey = input.apiKey.trim() || 'ollama-local';
  const { rows } = await runServiceQuery<PoolRow & Record<string, unknown>>(
    'worker',
    `INSERT INTO public.ai_api_key_pool (
       id, account_id, label, provider, model, base_url, api_key_enc, task_tag, priority, is_active
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     RETURNING *`,
    [
      id,
      accountId,
      input.label.trim() || `${input.provider} key`,
      input.provider,
      input.model.trim(),
      input.baseUrl?.trim() || null,
      encrypt(apiKey),
      taskTag,
      Math.max(1, Math.min(999, Math.round(input.priority ?? 10))),
      input.isActive ?? true,
    ]
  );
  return toSafe(rows[0]);
}

export async function updateAiPoolKey(
  accountId: string,
  id: string,
  patch: Partial<{
    label: string;
    provider: AiProvider;
    model: string;
    baseUrl: string | null;
    apiKey: string;
    taskTag: AiTaskTag;
    priority: number;
    isActive: boolean;
  }>
): Promise<SafeAiPoolKey | null> {
  await ensureAiKeyPoolSchema();
  const { rows: existingRows } = await runServiceQuery<PoolRow & Record<string, unknown>>(
    'worker',
    `SELECT * FROM public.ai_api_key_pool WHERE account_id = $1 AND id = $2 LIMIT 1`,
    [accountId, id]
  );
  const ex = existingRows[0];
  if (!ex) return null;

  const { rows } = await runServiceQuery<PoolRow & Record<string, unknown>>(
    'worker',
    `UPDATE public.ai_api_key_pool SET
       label = $3,
       provider = $4,
       model = $5,
       base_url = $6,
       api_key_enc = $7,
       task_tag = $8,
       priority = $9,
       is_active = $10,
       updated_at = now()
     WHERE account_id = $1 AND id = $2
     RETURNING *`,
    [
      accountId,
      id,
      patch.label !== undefined ? patch.label.trim() || ex.label : ex.label,
      patch.provider ?? ex.provider,
      patch.model !== undefined ? patch.model.trim() || ex.model : ex.model,
      patch.baseUrl !== undefined ? patch.baseUrl?.trim() || null : ex.base_url,
      patch.apiKey && patch.apiKey.trim() ? encrypt(patch.apiKey.trim()) : ex.api_key_enc,
      patch.taskTag ?? ex.task_tag,
      patch.priority !== undefined
        ? Math.max(1, Math.min(999, Math.round(patch.priority)))
        : ex.priority,
      patch.isActive ?? ex.is_active,
    ]
  );
  return rows[0] ? toSafe(rows[0]) : null;
}

export async function deleteAiPoolKey(accountId: string, id: string): Promise<boolean> {
  await ensureAiKeyPoolSchema();
  const res = await runServiceQuery(
    'worker',
    `DELETE FROM public.ai_api_key_pool WHERE account_id = $1 AND id = $2`,
    [accountId, id]
  );
  return (res.rowCount ?? 0) > 0;
}

export async function markAiPoolKeyStatus(
  id: string,
  errorMessage: string | null
): Promise<void> {
  try {
    await runServiceQuery(
      'worker',
      `UPDATE public.ai_api_key_pool
       SET last_used_at = now(),
           last_error = $2,
           updated_at = now()
       WHERE id = $1`,
      [id, errorMessage ? errorMessage.slice(0, 300) : null]
    );
  } catch {
    // Non-fatal
  }
}
