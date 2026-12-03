import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { loadAiConfig } from '@/lib/ai/config';
import { retrieveKnowledge } from '@/lib/ai/knowledge';
import { latestUserMessage } from '@/lib/ai/query';
import { localAiAllowed } from '@/lib/ai/providers/openai-compatible';
import { streamReply } from '@/lib/ai/stream';
import { AiError } from '@/lib/ai/types';
import { phonePrompt } from '@/lib/voice/phone-prompt';
import {
  answerStream,
  readFacts,
  readMessages,
} from '@/lib/voice/answer-stream';
import { localTestConfig } from '@/lib/voice/local-model';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

/**
 * POST /api/ai/voice-test  (agent+)
 *
 * The Playground's path (knowledge base + auto-reply prompt + configured
 * provider), but streamed as newline-delimited JSON with timings so the
 * voice test can start speaking on the first sentence. Touches neither
 * WhatsApp nor the phone network, and stores nothing.
 */
export async function POST(request: Request) {
  const started = performance.now();
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    for (const limit of [
      checkRateLimit(`ai-voice-test:${userId}`, RATE_LIMITS.aiDraft),
      checkRateLimit(`ai-draft-acct:${accountId}`, RATE_LIMITS.aiDraftAccount),
    ]) {
      if (!limit.success) return rateLimitResponse(limit);
    }

    const body = await request.json().catch(() => null);
    const useLocal = body?.local === true;

    // Load the local model and its fixed instructions before the first
    // question. Local only: a hosted provider would charge for it.
    if (useLocal && body?.warm === true) {
      const saved = await loadAiConfig(supabase, accountId, {
        requireActive: false,
      }).catch(() => null);
      const config = localTestConfig(saved);
      for await (const chunk of streamReply({
        config,
        systemPrompt: phonePrompt(
          [config.systemPrompt ?? '', readFacts(body)].filter(Boolean)
        ),
        messages: [{ role: 'user', content: 'Hi' }],
        signal: request.signal,
      })) {
        if (chunk.text) break;
      }
      return new Response(null, { status: 204 });
    }

    const messages = readMessages(body);
    if (!messages) {
      return NextResponse.json(
        { error: t('ai.sendMessageToTest') },
        { status: 400 }
      );
    }

    const loadSaved = loadAiConfig(supabase, accountId, {
      requireActive: false,
    }).catch((err) => {
      console.error('[ai/voice-test] loadAiConfig error:', err);
      if (useLocal) return null;
      throw new AiError(t('ai.storedKeyUndecryptable'), {
        code: 'key_decrypt_failed',
        status: 400,
      });
    });
    const question = latestUserMessage(messages);
    // The local model never uses the saved embeddings key, so its lookup
    // doesn't have to wait for the saved setup.
    const [saved, localKnowledge] = await Promise.all([
      loadSaved,
      useLocal
        ? retrieveKnowledge(
            supabase,
            accountId,
            { embeddingsApiKey: null },
            question
          )
        : null,
    ]);
    const config = useLocal ? localTestConfig(saved) : saved;
    if (!config) {
      return NextResponse.json(
        {
          error: t('ai.noAgentConfigured'),
          code: 'ai_not_configured',
          local_available: localAiAllowed(),
        },
        { status: 400 }
      );
    }
    const knowledge =
      localKnowledge ??
      (await retrieveKnowledge(supabase, accountId, config, question));
    return answerStream({
      config,
      facts: readFacts(body),
      knowledge,
      messages,
      started,
      request,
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
