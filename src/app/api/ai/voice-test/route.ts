import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { loadAiConfig } from '@/lib/ai/config';
import { resolveAiPoolKeysForTask } from '@/lib/ai/key-pool';
import { retrieveKnowledge } from '@/lib/ai/knowledge';
import { latestUserMessage } from '@/lib/ai/query';
import { localAiAllowed } from '@/lib/ai/providers/openai-compatible';
import { streamReply } from '@/lib/ai/stream';
import { AiError } from '@/lib/ai/types';
import { phonePrompt } from '@/lib/voice/phone-prompt';
import {
  getCallInstructions,
  getDecryptedVoiceAiConfig,
} from '@/lib/voice/whatsapp-calling';
import {
  answerStream,
  readCallerLanguage,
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
    const { accountId, userId } = await requireRole('agent');
    // Reads of saved AI keys must run in the account's tenant scope; without
    // it, row-level security hides them and every call says "not configured".
    return await runWithTenantScopeSafe({ accountId, userId }, () =>
      answer(request, started, accountId, userId)
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}

async function answer(
  request: Request,
  started: number,
  accountId: string,
  userId: string
): Promise<Response> {
  try {
    for (const limit of [
      checkRateLimit(`ai-voice-test:${userId}`, RATE_LIMITS.aiDraft),
      checkRateLimit(`ai-draft-acct:${accountId}`, RATE_LIMITS.aiDraftAccount),
    ]) {
      if (!limit.success) return rateLimitResponse(limit);
    }

    const body = await request.json().catch(() => null);
    const useLocal = body?.local === true;

    if (useLocal && !localAiAllowed()) {
      return NextResponse.json(
        {
          error:
            'Local qwen2.5:7b is only available when running on your computer. On this server, add a hosted AI provider key in AI Agents → Setup.',
          code: 'local_ai_disabled',
          local_available: false,
        },
        { status: 400 }
      );
    }

    // Load the local model and its fixed instructions before the first
    // question. Local only: a hosted provider would charge for it.
    if (useLocal && body?.warm === true) {
      const saved = await loadAiConfig(accountId, {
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

    const loadSaved = loadAiConfig(accountId, {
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
        ? retrieveKnowledge(accountId, { embeddingsApiKey: null }, question)
        : null,
    ]);
    let config = useLocal ? localTestConfig(saved) : saved;
    let dedicatedCallInstructions: string | null = null;
    if (!useLocal) {
      const [voiceAi, callInstr] = await Promise.all([
        getDecryptedVoiceAiConfig(accountId),
        getCallInstructions(accountId),
      ]);
      dedicatedCallInstructions = callInstr;
      if (voiceAi) {
        config = {
          provider: voiceAi.provider,
          model: voiceAi.model,
          baseUrl: voiceAi.baseUrl,
          apiKey: voiceAi.apiKey,
          systemPrompt: voiceAi.callInstructions ?? saved?.systemPrompt ?? null,
          isActive: true,
          autoReplyEnabled: true,
          replyMode: 'live',
          autoReplyMaxPerConversation: 3,
          handoffAgentId: null,
          embeddingsApiKey: saved?.embeddingsApiKey ?? null,
        };
      }
    }
    if (!config && !useLocal) {
      // Automatically fall back to an active key in the Multi-Key Pool if Setup's single key isn't saved.
      const poolKeys = await resolveAiPoolKeysForTask(accountId, 'replies');
      const pk = poolKeys[0];
      if (pk) {
        config = {
          provider: pk.provider,
          model: pk.model,
          baseUrl: pk.baseUrl,
          apiKey: pk.apiKey,
          systemPrompt: dedicatedCallInstructions ?? null,
          isActive: true,
          autoReplyEnabled: true,
          replyMode: 'live',
          autoReplyMaxPerConversation: 3,
          handoffAgentId: null,
          embeddingsApiKey: null,
        };
      }
    }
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
    const baseFacts = readFacts(body);
    const mergedFacts = dedicatedCallInstructions
      ? `CALL INSTRUCTIONS:\n${dedicatedCallInstructions}\n\n${baseFacts}`.trim()
      : baseFacts;
    const knowledge =
      localKnowledge ?? (await retrieveKnowledge(accountId, config, question));
    return answerStream({
      config,
      facts: mergedFacts,
      callerLanguage: readCallerLanguage(body),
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
