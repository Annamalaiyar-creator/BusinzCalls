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
}

export async function loadAiConfig(
  accountId: string,
  opts: { requireActive?: boolean } = {}
): Promise<AiConfig | null> {
  const { requireActive = true } = opts;
  const { rows } = await query<AiConfigRow>(
    `SELECT provider, model, base_url, api_key, system_prompt,
            is_active, auto_reply_enabled, reply_mode, approved_test_numbers,
            auto_reply_max_per_conversation, handoff_agent_id, embeddings_api_key
     FROM public.ai_configs
     WHERE account_id = $1
     LIMIT 1`,
    [accountId]
  );

  const row = rows[0];
  if (!row) return null;
  if (requireActive && !row.is_active) return null;
  if (!row.api_key) return null;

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

  const replyMode: AiReplyMode =
    row.reply_mode === 'test' || row.reply_mode === 'live' || row.reply_mode === 'disabled'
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
    approvedTestNumbers:
      Array.isArray(row.approved_test_numbers) && row.approved_test_numbers.length > 0
        ? row.approved_test_numbers
        : [...DEFAULT_APPROVED_TEST_NUMBERS],
    autoReplyMaxPerConversation: row.auto_reply_max_per_conversation,
    handoffAgentId: row.handoff_agent_id,
    embeddingsApiKey,
  };
}

export async function loadEmbeddingsKey(
  accountId: string
): Promise<{ key: string | null; corrupt: boolean }> {
  try {
    const { rows } = await query<{ embeddings_api_key: string | null }>(
      `SELECT embeddings_api_key FROM public.ai_configs WHERE account_id = $1 LIMIT 1`,
      [accountId]
    );
    const enc = rows[0]?.embeddings_api_key;
    if (!enc) return { key: null, corrupt: false };
    try {
      return { key: decrypt(enc), corrupt: false };
    } catch {
      console.error(
        `[ai config] embeddings key for account ${accountId} could not be decrypted — check ENCRYPTION_KEY.`
      );
      return { key: null, corrupt: true };
    }
  } catch {
    return { key: null, corrupt: false };
  }
}
