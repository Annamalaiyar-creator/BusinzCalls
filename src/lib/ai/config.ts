import { query } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  DEFAULT_APPROVED_TEST_NUMBERS,
  type AiReplyMode,
} from './reply-eligibility';
import type { AiConfig } from './types';

interface AiConfigRow {
  provider: 'openai' | 'anthropic' | 'openai_compatible';
  model: string;
  base_url: string | null;
  api_key: string;
  system_prompt: string | null;
  is_active: boolean;
  auto_reply_enabled: boolean;
  reply_mode?: AiReplyMode;
  approved_test_numbers?: string[] | null;
  auto_reply_max_per_conversation: number;
  handoff_agent_id: string | null;
  embeddings_api_key: string | null;
  whatsapp_config_id?: string | null;
  inherit_workspace_defaults?: boolean;
}

function rowToAiConfig(
  accountId: string,
  row: AiConfigRow,
  overrideSafetyDisabled = false
): AiConfig {
  let embeddingsApiKey: string | null = null;
  if (row.embeddings_api_key) {
    try {
      embeddingsApiKey = decrypt(row.embeddings_api_key);
    } catch {
      console.error(
        `[ai config] embeddings key for account ${accountId} could not be decrypted — check ENCRYPTION_KEY; semantic search is disabled until it is re-entered.`
      );
      embeddingsApiKey = null;
    }
  }

  const replyMode: AiReplyMode = overrideSafetyDisabled
    ? 'disabled'
    : row.reply_mode === 'test' ||
        row.reply_mode === 'live' ||
        row.reply_mode === 'disabled'
      ? row.reply_mode
      : row.auto_reply_enabled
        ? 'live'
        : 'disabled';

  return {
    provider: row.provider,
    model: row.model,
    baseUrl: row.base_url,
    apiKey: decrypt(row.api_key),
    systemPrompt: row.system_prompt,
    isActive: row.is_active,
    autoReplyEnabled: replyMode !== 'disabled',
    replyMode,
    approvedTestNumbers: overrideSafetyDisabled
      ? []
      : Array.isArray(row.approved_test_numbers)
        ? row.approved_test_numbers
        : [...DEFAULT_APPROVED_TEST_NUMBERS],
    autoReplyMaxPerConversation: row.auto_reply_max_per_conversation,
    handoffAgentId: row.handoff_agent_id,
    embeddingsApiKey,
  };
}

export async function loadAiConfig(
  accountId: string,
  opts: { requireActive?: boolean; whatsappConfigId?: string | null } = {}
): Promise<AiConfig | null> {
  const { requireActive = true, whatsappConfigId } = opts;

  if (whatsappConfigId) {
    const { rows: connRows } = await query<AiConfigRow>(
      `SELECT provider, model, base_url, api_key, system_prompt,
              is_active, auto_reply_enabled, reply_mode, approved_test_numbers,
              auto_reply_max_per_conversation, handoff_agent_id, embeddings_api_key,
              whatsapp_config_id, inherit_workspace_defaults
       FROM public.ai_configs
       WHERE account_id = $1 AND whatsapp_config_id = $2
       LIMIT 1`,
      [accountId, whatsappConfigId]
    );
    const connRow = connRows[0];
    if (connRow) {
      if (requireActive && !connRow.is_active) return null;
      if (!connRow.api_key) return null;
      return rowToAiConfig(accountId, connRow, false);
    }

    // Fallback to workspace default ONLY for provider/model/key/prompt;
    // never inherit another number's reply_mode or approved_test_numbers.
    const { rows: defaultRows } = await query<AiConfigRow>(
      `SELECT provider, model, base_url, api_key, system_prompt,
              is_active, auto_reply_enabled, reply_mode, approved_test_numbers,
              auto_reply_max_per_conversation, handoff_agent_id, embeddings_api_key,
              whatsapp_config_id
       FROM public.ai_configs
       WHERE account_id = $1 AND whatsapp_config_id IS NULL
       LIMIT 1`,
      [accountId]
    );
    const defRow = defaultRows[0];
    if (!defRow) return null;
    if (requireActive && !defRow.is_active) return null;
    if (!defRow.api_key) return null;
    return rowToAiConfig(accountId, defRow, true);
  }

  const { rows } = await query<AiConfigRow>(
    `SELECT provider, model, base_url, api_key, system_prompt,
            is_active, auto_reply_enabled, reply_mode, approved_test_numbers,
            auto_reply_max_per_conversation, handoff_agent_id, embeddings_api_key
     FROM public.ai_configs
     WHERE account_id = $1
       AND COALESCE(api_key, '') <> ''
     ORDER BY (whatsapp_config_id IS NULL) DESC, is_active DESC, updated_at DESC
     LIMIT 1`,
    [accountId]
  );

  const row = rows[0];
  if (!row) return null;
  if (requireActive && !row.is_active) return null;
  if (!row.api_key) return null;

  return rowToAiConfig(accountId, row, false);
}

export async function loadEmbeddingsKey(
  accountId: string
): Promise<{ key: string | null; corrupt: boolean }> {
  const { rows } = await query<{ embeddings_api_key: string | null }>(
    `SELECT embeddings_api_key
     FROM public.ai_configs
     WHERE account_id = $1
     ORDER BY (whatsapp_config_id IS NULL) DESC, is_active DESC, updated_at DESC
     LIMIT 1`,
    [accountId]
  );
  const row = rows[0];
  if (!row?.embeddings_api_key) return { key: null, corrupt: false };
  try {
    return { key: decrypt(row.embeddings_api_key), corrupt: false };
  } catch {
    console.error(
      `[ai config] embeddings key for account ${accountId} could not be decrypted — check ENCRYPTION_KEY.`
    );
    return { key: null, corrupt: true };
  }
}
