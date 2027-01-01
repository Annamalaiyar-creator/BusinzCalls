import { NextResponse } from 'next/server';
import {
  toErrorResponse,
  withAccountContext,
  withRole,
} from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { encrypt, decrypt } from '@/lib/whatsapp/encryption';
import { validateAiCredentials } from '@/lib/ai/validate';
import { embedTexts } from '@/lib/ai/embeddings';
import { AiError, type AiProvider } from '@/lib/ai/types';
import { normalizeOpenAiCompatibleBaseUrl } from '@/lib/ai/providers/openai-compatible';
import { canReuseStoredAiKey } from '@/lib/ai/stored-key';
import {
  DEFAULT_APPROVED_TEST_NUMBERS,
  normalizeTestNumbersList,
  type AiReplyMode,
} from '@/lib/ai/reply-eligibility';
import { getT } from '@/lib/i18n/translate';
import { assertUserCanAccessConnection } from '@/lib/whatsapp/connections';

const t = getT('Api');

function bad(message: string) {
  return NextResponse.json({ error: message }, { status: 400 });
}

/**
 * GET /api/ai/config
 *
 * Any member may read the config so the inbox/settings can reflect
 * whether AI is set up. The encrypted key is NEVER returned — only a
 * `has_key` flag; the settings form shows a masked placeholder.
 */
export async function GET(request: Request) {
  try {
    return await withAccountContext(async ({ accountId, userId, role }) => {
    const { searchParams } = new URL(request.url);
    const whatsappConfigId = searchParams.get('whatsapp_config_id')?.trim() || null;

    if (whatsappConfigId) {
      await assertUserCanAccessConnection({
        accountId,
        userId,
        role,
        whatsappConfigId,
      });
    }

    let data: Record<string, unknown> | undefined;
    try {
      const res = whatsappConfigId
        ? await query<Record<string, unknown>>(
            `SELECT provider, model, base_url, system_prompt, is_active,
                    auto_reply_enabled, reply_mode, approved_test_numbers,
                    auto_reply_max_per_conversation,
                    auto_resume_minutes, ai_control_mode, employee_can_toggle_ai,
                    handoff_agent_id, api_key, embeddings_api_key,
                    whatsapp_config_id, inherit_workspace_defaults
             FROM public.ai_configs
             WHERE account_id = $1 AND whatsapp_config_id = $2
             LIMIT 1`,
            [accountId, whatsappConfigId]
          )
        : await query<Record<string, unknown>>(
            `SELECT provider, model, base_url, system_prompt, is_active,
                    auto_reply_enabled, reply_mode, approved_test_numbers,
                    auto_reply_max_per_conversation,
                    auto_resume_minutes, ai_control_mode, employee_can_toggle_ai,
                    handoff_agent_id, api_key, embeddings_api_key,
                    whatsapp_config_id, inherit_workspace_defaults
             FROM public.ai_configs
             WHERE account_id = $1
             ORDER BY (whatsapp_config_id IS NULL) DESC, is_active DESC, updated_at DESC
             LIMIT 1`,
            [accountId]
          );
      data = res.rows[0];
    } catch (error) {
      console.error('[ai/config GET] fetch error:', error);
      return NextResponse.json(
        { error: t('ai.loadConfigFailed') },
        { status: 500 }
      );
    }

    if (!data) return NextResponse.json({ configured: false });
    const { api_key, embeddings_api_key, ...safe } = data;
    return NextResponse.json({
      configured: true,
      has_key: !!api_key,
      has_embeddings_key: !!embeddings_api_key,
      ...safe,
    });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * POST /api/ai/config  (admin+)
 *
 * Upsert the account's AI config. Validates the key with the provider
 * before persisting (mirrors the WhatsApp config verifying with Meta
 * first), then stores the key AES-256-GCM-encrypted. When `api_key` is
 * omitted the existing stored key is reused (the form sends it only
 * when the user re-enters it).
 */
export async function POST(request: Request) {
  try {
    return await withRole('admin', async ({ accountId, userId }) => {
    const limit = checkRateLimit(
      `ai-config:${userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object')
      return bad(t('common.invalidRequestBody'));

    const provider = body.provider as AiProvider;
    if (
      provider !== 'openai' &&
      provider !== 'anthropic' &&
      provider !== 'openai_compatible'
    ) {
      return bad(t('ai.providerInvalid'));
    }
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model) return bad(t('ai.modelRequired'));

    const baseUrlProvided = 'base_url' in body;
    const requestedBaseUrl =
      typeof body.base_url === 'string' ? body.base_url.trim() : '';

    const systemPrompt =
      typeof body.system_prompt === 'string' && body.system_prompt.trim()
        ? body.system_prompt.trim()
        : null;
    const isActive =
      body.is_active === undefined ? true : body.is_active === true;
    let replyMode: AiReplyMode = 'disabled';
    if (typeof body.reply_mode === 'string') {
      if (
        body.reply_mode !== 'disabled' &&
        body.reply_mode !== 'test' &&
        body.reply_mode !== 'live'
      ) {
        return bad('Invalid reply_mode. Must be disabled, test, or live.');
      }
      replyMode = body.reply_mode;
    } else if (body.auto_reply_enabled === true) {
      replyMode = 'live';
    }
    const autoReplyEnabled = replyMode !== 'disabled';

    let approvedTestNumbers: string[] | undefined;
    if ('approved_test_numbers' in body) {
      const parsed = normalizeTestNumbersList(body.approved_test_numbers);
      if (parsed.invalid.length > 0) {
        return bad(
          `Invalid E.164 test phone number(s): ${parsed.invalid.join(', ')}`
        );
      }
      approvedTestNumbers = parsed.numbers;
    }

    let maxPer = Number(body.auto_reply_max_per_conversation);
    if (!Number.isFinite(maxPer)) maxPer = 3;
    maxPer = Math.min(20, Math.max(1, Math.floor(maxPer)));

    // Handoff routing target for auto-reply. A non-empty string must be a
    // member of this account (else the conversation would be assigned to a
    // stranger); an empty string / null means "leave unassigned" (the
    // shared queue). Absent → left unchanged on update below.
    const rawHandoff =
      typeof body.handoff_agent_id === 'string'
        ? body.handoff_agent_id.trim()
        : '';
    const handoffProvided = 'handoff_agent_id' in body;
    let handoffAgentId: string | null = null;
    if (rawHandoff) {
      const { rows: members } = await query<{ user_id: string }>(
        `SELECT user_id FROM public.profiles
         WHERE account_id = $1 AND user_id = $2
         LIMIT 1`,
        [accountId, rawHandoff]
      );
      if (members.length === 0) return bad(t('ai.handoffNotMember'));
      handoffAgentId = rawHandoff;
    }

    const rawKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';

    // Embeddings key (optional, for semantic KB search): a non-empty
    // string sets/replaces it; an explicit null clears it; absent leaves
    // it unchanged. The form only sends it when the admin edits it.
    const rawEmbeddingsKey =
      typeof body.embeddings_api_key === 'string'
        ? body.embeddings_api_key.trim()
        : '';
    const clearEmbeddingsKey = body.embeddings_api_key === null;

    const targetWhatsappConfigId =
      typeof body.whatsapp_config_id === 'string' && body.whatsapp_config_id.trim()
        ? body.whatsapp_config_id.trim()
        : null;
    if (targetWhatsappConfigId) {
      const { rows: wcRows } = await query<{ id: string }>(
        `SELECT id FROM public.whatsapp_config WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [targetWhatsappConfigId, accountId]
      );
      if (wcRows.length === 0) {
        return bad('Invalid whatsapp_config_id for this workspace.');
      }
    }

    const { rows: existingRows } = await query<{
      id: string;
      provider: AiProvider;
      model: string;
      base_url: string | null;
      api_key: string;
    }>(
      targetWhatsappConfigId
        ? `SELECT id, provider, model, base_url, api_key
           FROM public.ai_configs
           WHERE account_id = $1 AND whatsapp_config_id = $2
           LIMIT 1`
        : `SELECT id, provider, model, base_url, api_key
           FROM public.ai_configs
           WHERE account_id = $1 AND whatsapp_config_id IS NULL
           LIMIT 1`,
      targetWhatsappConfigId ? [accountId, targetWhatsappConfigId] : [accountId]
    );
    const existing = existingRows[0] ?? null;

    let apiKeyPlain: string;
    let baseUrl: string | null = null;
    if (provider === 'openai_compatible') {
      const candidate = baseUrlProvided
        ? requestedBaseUrl
        : existing?.provider === 'openai_compatible'
          ? (existing.base_url ?? '').trim()
          : '';
      if (!candidate) return bad(t('ai.baseUrlRequired'));
      try {
        normalizeOpenAiCompatibleBaseUrl(candidate);
      } catch (err) {
        return bad(
          err instanceof AiError ? err.message : t('ai.baseUrlInvalid')
        );
      }
      baseUrl = candidate;
    }
    if (rawKey) {
      apiKeyPlain = rawKey;
    } else if (
      existing?.api_key &&
      canReuseStoredAiKey(existing, provider, baseUrl)
    ) {
      try {
        apiKeyPlain = decrypt(existing.api_key);
      } catch {
        return bad(t('ai.storedKeyReenter'));
      }
    } else if (!existing && targetWhatsappConfigId) {
      const { rows: fallbackRows } = await query<{
        provider: AiProvider;
        model: string;
        base_url: string | null;
        api_key: string;
      }>(
        `SELECT provider, model, base_url, api_key
         FROM public.ai_configs
         WHERE account_id = $1 AND api_key IS NOT NULL
         ORDER BY (whatsapp_config_id IS NULL) DESC, is_active DESC, updated_at DESC
         LIMIT 1`,
        [accountId]
      );
      const fb = fallbackRows[0];
      if (fb?.api_key && canReuseStoredAiKey(fb, provider, baseUrl)) {
        try {
          apiKeyPlain = decrypt(fb.api_key);
        } catch {
          return bad(t('ai.apiKeyRequired'));
        }
      } else {
        return bad(t('ai.apiKeyRequired'));
      }
    } else {
      return bad(t('ai.apiKeyRequired'));
    }

    // Only spend a provider round-trip when the credentials that affect
    // reachability actually changed. A save that just flips a toggle or
    // edits the system prompt on an existing, already-validated config
    // skips the call — no wasted token/latency on the account's key.
    const credentialsChanged =
      !existing ||
      rawKey !== '' ||
      provider !== existing.provider ||
      model !== existing.model ||
      baseUrl !== (existing.base_url ?? null);

    if (credentialsChanged) {
      try {
        await validateAiCredentials({
          provider,
          model,
          apiKey: apiKeyPlain,
          baseUrl,
          systemPrompt,
          isActive,
          autoReplyEnabled,
          autoReplyMaxPerConversation: maxPer,
          handoffAgentId: null,
          embeddingsApiKey: null,
        });
      } catch (err) {
        if (err instanceof AiError) {
          return NextResponse.json(
            { error: err.message, code: err.code },
            { status: 400 }
          );
        }
        console.error('[ai/config POST] validation error:', err);
        return bad(t('ai.validateWithProviderFailed'));
      }
    }

    // Validate a new embeddings key before storing (a cheap 1-input
    // embed), same "verify before save" discipline as the chat key.
    if (rawEmbeddingsKey) {
      try {
        await embedTexts(rawEmbeddingsKey, ['ping']);
      } catch (err) {
        if (err instanceof AiError) {
          return NextResponse.json(
            {
              error: t('ai.embeddingsKeyError', { message: err.message }),
              code: err.code,
            },
            { status: 400 }
          );
        }
        console.error('[ai/config POST] embeddings validation error:', err);
        return bad(t('ai.validateEmbeddingsFailed'));
      }
    }

    const encryptedKey = rawKey ? encrypt(rawKey) : null;
    const shared: Record<string, unknown> = {
      provider,
      model,
      base_url: baseUrl,
      system_prompt: systemPrompt,
      is_active: isActive,
      auto_reply_enabled: autoReplyEnabled,
      reply_mode: replyMode,
      auto_reply_max_per_conversation: maxPer,
      whatsapp_config_id: targetWhatsappConfigId,
      inherit_workspace_defaults: body.inherit_workspace_defaults === true,
    };
    if (approvedTestNumbers !== undefined) {
      shared.approved_test_numbers = approvedTestNumbers;
    } else if (!existing) {
      shared.approved_test_numbers = [...DEFAULT_APPROVED_TEST_NUMBERS];
    }
    if (body.auto_resume_minutes !== undefined) {
      if (body.auto_resume_minutes === null) {
        shared.auto_resume_minutes = null;
      } else if (
        typeof body.auto_resume_minutes === 'number' &&
        Number.isFinite(body.auto_resume_minutes) &&
        body.auto_resume_minutes > 0
      ) {
        shared.auto_resume_minutes = Math.round(body.auto_resume_minutes);
      }
    }
    if (
      body.ai_control_mode === 'ai_active' ||
      body.ai_control_mode === 'draft_only' ||
      body.ai_control_mode === 'ai_disabled'
    ) {
      shared.ai_control_mode = body.ai_control_mode;
    }
    if (typeof body.employee_can_toggle_ai === 'boolean') {
      shared.employee_can_toggle_ai = body.employee_can_toggle_ai;
    }
    // Only touch the handoff target when the form actually sent the field,
    // so a partial save (e.g. flipping a toggle) doesn't wipe it.
    if (handoffProvided) shared.handoff_agent_id = handoffAgentId;
    if (rawEmbeddingsKey) {
      shared.embeddings_api_key = encrypt(rawEmbeddingsKey);
    } else if (clearEmbeddingsKey) {
      shared.embeddings_api_key = null;
    }

    if (existing) {
      const payload = encryptedKey
        ? { ...shared, api_key: encryptedKey }
        : shared;
      const setClauses = ['updated_at = now()'];
      const values: unknown[] = [];
      for (const [k, v] of Object.entries(payload)) {
        values.push(v);
        setClauses.push(`${k} = $${values.length}`);
      }
      values.push(existing.id, accountId);
      try {
        await query(
          `UPDATE public.ai_configs
           SET ${setClauses.join(', ')}
           WHERE id = $${values.length - 1} AND account_id = $${values.length}`,
          values
        );
      } catch (upErr) {
        console.error('[ai/config POST] update error:', upErr);
        return NextResponse.json(
          { error: t('ai.saveConfigFailed') },
          { status: 500 }
        );
      }
    } else {
      const payload = {
        account_id: accountId,
        created_by: userId,
        api_key: encryptedKey,
        ...shared,
      };
      const cols = Object.keys(payload);
      const vals = Object.values(payload);
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
      try {
        await query(
          `INSERT INTO public.ai_configs (${cols.join(', ')}) VALUES (${placeholders})`,
          vals
        );
      } catch (insErr) {
        console.error('[ai/config POST] insert error:', insErr);
        return NextResponse.json(
          { error: t('ai.saveConfigFailed') },
          { status: 500 }
        );
      }
    }

    return NextResponse.json({ success: true });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * DELETE /api/ai/config  (admin+)
 *
 * Removes the account's AI config (turns everything off and forgets the
 * key). Also used to recover from a corrupted encrypted key.
 */
export async function DELETE(request: Request) {
  try {
    return await withRole('admin', async ({ accountId }) => {
    const { searchParams } = new URL(request.url);
    const whatsappConfigId = searchParams.get('whatsapp_config_id')?.trim() || null;
    try {
      if (whatsappConfigId) {
        await query(
          `DELETE FROM public.ai_configs
           WHERE account_id = $1 AND whatsapp_config_id = $2`,
          [accountId, whatsappConfigId]
        );
      } else {
        await query(
          `DELETE FROM public.ai_configs
           WHERE account_id = $1 AND whatsapp_config_id IS NULL`,
          [accountId]
        );
      }
    } catch (error) {
      console.error('[ai/config DELETE] error:', error);
      return NextResponse.json(
        { error: t('ai.deleteConfigFailed') },
        { status: 500 }
      );
    }
    return NextResponse.json({ success: true });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
