import { NextResponse } from 'next/server';
import { toErrorResponse, withRole } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { decrypt } from '@/lib/whatsapp/encryption';
import { validateAiCredentials } from '@/lib/ai/validate';
import { AiError, type AiProvider } from '@/lib/ai/types';
import { normalizeOpenAiCompatibleBaseUrl } from '@/lib/ai/providers/openai-compatible';
import { canReuseStoredAiKey } from '@/lib/ai/stored-key';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

/**
 * POST /api/ai/test  (admin+)
 *
 * "Test key" button: validate a candidate provider/model/key against
 * the provider WITHOUT saving. When `api_key` is omitted the stored
 * key is used, so an admin can re-test an existing config (e.g. after
 * changing the model). Returns `{ ok: true }` on success, 400 with the
 * provider's message on failure.
 */
export async function POST(request: Request) {
  try {
    return await withRole('admin', async ({ accountId, userId }) => {
    const limit = checkRateLimit(`ai-test:${userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: t('common.invalidRequestBody') },
        { status: 400 }
      );
    }

    const provider = body.provider as AiProvider;
    if (
      provider !== 'openai' &&
      provider !== 'anthropic' &&
      provider !== 'openai_compatible'
    ) {
      return NextResponse.json(
        { error: t('ai.providerInvalid') },
        { status: 400 }
      );
    }
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model) {
      return NextResponse.json(
        { error: t('ai.modelRequired') },
        { status: 400 }
      );
    }
    const baseUrlProvided = 'base_url' in body;
    const requestedBaseUrl =
      typeof body.base_url === 'string' ? body.base_url.trim() : '';
    let existing: {
      api_key: string;
      provider: AiProvider;
      base_url: string | null;
    } | null = null;

    const whatsappConfigId =
      typeof body.whatsapp_config_id === 'string' && body.whatsapp_config_id.trim()
        ? body.whatsapp_config_id.trim()
        : null;

    const rawKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';
    let apiKeyPlain = rawKey;
    if (!apiKeyPlain || provider === 'openai_compatible') {
      const { rows } = whatsappConfigId
        ? await query<{
            api_key: string;
            provider: AiProvider;
            base_url: string | null;
          }>(
            `SELECT api_key, provider, base_url
             FROM public.ai_configs
             WHERE account_id = $1 AND whatsapp_config_id = $2
             LIMIT 1`,
            [accountId, whatsappConfigId]
          )
        : await query<{
            api_key: string;
            provider: AiProvider;
            base_url: string | null;
          }>(
            `SELECT api_key, provider, base_url
             FROM public.ai_configs
             WHERE account_id = $1
             ORDER BY (whatsapp_config_id IS NULL) DESC, is_active DESC, updated_at DESC
             LIMIT 1`,
            [accountId]
          );
      existing = rows[0] ?? null;
    }
    let baseUrl: string | null = null;
    if (provider === 'openai_compatible') {
      const candidate = baseUrlProvided
        ? requestedBaseUrl
        : existing?.provider === 'openai_compatible'
          ? (existing.base_url ?? '').trim()
          : '';
      if (!candidate)
        return NextResponse.json(
          { error: t('ai.baseUrlRequired'), code: 'invalid_base_url' },
          { status: 400 }
        );
      try {
        normalizeOpenAiCompatibleBaseUrl(candidate);
      } catch (err) {
        return NextResponse.json(
          {
            error:
              err instanceof AiError ? err.message : t('ai.baseUrlInvalid'),
            code: 'invalid_base_url',
          },
          { status: 400 }
        );
      }
      baseUrl = candidate;
    }

    if (!apiKeyPlain) {
      if (
        !existing?.api_key ||
        !canReuseStoredAiKey(existing, provider, baseUrl)
      ) {
        return NextResponse.json(
          { error: t('ai.enterApiKey') },
          { status: 400 }
        );
      }
      try {
        apiKeyPlain = decrypt(existing.api_key);
      } catch {
        return NextResponse.json(
          { error: t('ai.storedKeyReenter') },
          { status: 400 }
        );
      }
    }

    try {
      await validateAiCredentials({
        provider,
        model,
        apiKey: apiKeyPlain,
        baseUrl,
        systemPrompt: null,
        isActive: true,
        autoReplyEnabled: false,
        autoReplyMaxPerConversation: 3,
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
      console.error('[ai/test] validation error:', err);
      return NextResponse.json(
        { error: t('ai.validateFailed') },
        { status: 400 }
      );
    }

    return NextResponse.json({ ok: true });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
