import { NextResponse } from 'next/server';
import { toErrorResponse, withRole } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { loadAiConfig } from '@/lib/ai/config';
import { buildConversationContext } from '@/lib/ai/context';
import { retrieveKnowledge } from '@/lib/ai/knowledge';
import { generateReply } from '@/lib/ai/generate';
import { buildSystemPrompt } from '@/lib/ai/defaults';
import { latestUserMessage } from '@/lib/ai/query';
import { logAiUsage } from '@/lib/ai/usage';
import { AiError, type AiUsage } from '@/lib/ai/types';
import { getT } from '@/lib/i18n/translate';
import {
  assertUserCanAccessConnection,
  ConnectionAccessError,
  isAdminRole,
} from '@/lib/whatsapp/connections';
import {
  assertFeatureEnabled,
  reconcileMeteredUsage,
  reserveMeteredUsage,
} from '@/lib/entitlements/quotas';

const t = getT('Api');

export async function POST(request: Request) {
  try {
    return await withRole('agent', async ({ accountId, userId, role }) => {
    await assertFeatureEnabled(accountId, 'ai_agents');

    const userLimit = checkRateLimit(`ai-draft:${userId}`, RATE_LIMITS.aiDraft);
    if (!userLimit.success) return rateLimitResponse(userLimit);
    const accountLimit = checkRateLimit(
      `ai-draft-acct:${accountId}`,
      RATE_LIMITS.aiDraftAccount
    );
    if (!accountLimit.success) return rateLimitResponse(accountLimit);

    const body = await request.json().catch(() => null);
    const conversationId =
      body && typeof body.conversation_id === 'string'
        ? body.conversation_id
        : '';
    if (!conversationId) {
      return NextResponse.json(
        { error: t('ai.conversationIdRequired') },
        { status: 400 }
      );
    }

    let conversation:
      | { id: string; whatsapp_config_id: string | null }
      | undefined;
    try {
      const res = await query<{
        id: string;
        whatsapp_config_id: string | null;
      }>(
        `SELECT id, whatsapp_config_id FROM public.conversations WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [conversationId, accountId]
      );
      conversation = res.rows[0];
    } catch (convErr) {
      console.error('[ai/draft] conversation lookup error:', convErr);
      return NextResponse.json(
        { error: t('common.failedToLoadConversation') },
        { status: 500 }
      );
    }

    if (!conversation) {
      return NextResponse.json(
        { error: t('common.conversationNotFound') },
        { status: 404 }
      );
    }

    if (conversation.whatsapp_config_id && !isAdminRole(role)) {
      try {
        await assertUserCanAccessConnection({
          accountId,
          userId,
          role,
          whatsappConfigId: conversation.whatsapp_config_id,
        });
      } catch (err) {
        if (err instanceof ConnectionAccessError) {
          return NextResponse.json({ error: err.message }, { status: err.status });
        }
        throw err;
      }
    }

    const config = await loadAiConfig(accountId, {
      whatsappConfigId: conversation.whatsapp_config_id,
    }).catch((err) => {
      console.error('[ai/draft] loadAiConfig error:', err);
      throw new AiError(t('ai.storedKeyUndecryptable'), {
        code: 'key_decrypt_failed',
        status: 400,
      });
    });
    if (!config) {
      return NextResponse.json(
        {
          error: t('ai.notConfigured'),
          code: 'ai_not_configured',
        },
        { status: 400 }
      );
    }

    const messages = await buildConversationContext(conversationId);
    if (messages.length === 0) {
      return NextResponse.json(
        {
          error: t('ai.noMessages'),
          code: 'no_messages',
        },
        { status: 400 }
      );
    }

    const knowledge = await retrieveKnowledge(
      accountId,
      config,
      latestUserMessage(messages)
    );

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'draft',
      knowledge,
    });

    const draftReqKey = `draft:${accountId}:${conversationId}:${Date.now()}`;
    const draftTokKey = `${draftReqKey}:tokens`;
    const boundedTokens = 500;
    await reserveMeteredUsage({
      accountId,
      metricKey: 'ai_requests',
      amount: 1,
      idempotencyKey: draftReqKey,
    });
    try {
      await reserveMeteredUsage({
        accountId,
        metricKey: 'ai_tokens',
        amount: boundedTokens,
        idempotencyKey: draftTokKey,
      });
    } catch (tokErr) {
      await reconcileMeteredUsage({
        accountId,
        idempotencyKey: draftReqKey,
        status: 'released',
      }).catch(() => {});
      throw tokErr;
    }

    let text: string;
    let usage: AiUsage | null = null;
    try {
      const res = await generateReply({
        config,
        systemPrompt,
        messages,
      });
      text = res.text;
      usage = res.usage;
      await reconcileMeteredUsage({
        accountId,
        idempotencyKey: draftReqKey,
        status: 'committed',
        actualAmount: 1,
        inputTokens: usage?.promptTokens ?? 0,
        outputTokens: usage?.completionTokens ?? 0,
      }).catch(() => {});
      await reconcileMeteredUsage({
        accountId,
        idempotencyKey: draftTokKey,
        status: 'committed',
        actualAmount: (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0),
        inputTokens: usage?.promptTokens ?? 0,
        outputTokens: usage?.completionTokens ?? 0,
      }).catch(() => {});
    } catch (genErr) {
      await reconcileMeteredUsage({
        accountId,
        idempotencyKey: draftReqKey,
        status: 'released',
      }).catch(() => {});
      await reconcileMeteredUsage({
        accountId,
        idempotencyKey: draftTokKey,
        status: 'released',
      }).catch(() => {});
      throw genErr;
    }

    void logAiUsage({
      accountId,
      conversationId,
      mode: 'draft',
      provider: config.provider,
      model: config.model,
      usage,
    });

    return NextResponse.json({ draft: text });
    });
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status }
      );
    }
    return toErrorResponse(err);
  }
}
