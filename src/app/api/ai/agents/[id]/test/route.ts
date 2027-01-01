import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  agentToRuntimeAiConfig,
  detectHandoverTrigger,
  getDecryptedAiAgent,
  isWithinWorkingHours,
} from '@/lib/ai/agents';
import { evaluatePermittedCrmTools } from '@/lib/ai/crm-tools';
import { buildSystemPrompt } from '@/lib/ai/defaults';
import { generateReplyWithAuthorizedTools } from '@/lib/ai/tool-runner';
import { retrieveKnowledge } from '@/lib/ai/knowledge';
import { AiError } from '@/lib/ai/types';
import { assertFeatureEnabled, withAiMeteredUsage } from '@/lib/entitlements/quotas';

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { id } = await context.params;
    return await withRole('agent', async ({ accountId, userId }) => {
      await assertFeatureEnabled(accountId, 'ai_agents');

    const body = (await request.json().catch(() => null)) as {
      message?: unknown;
    } | null;
    const sampleMessage =
      typeof body?.message === 'string' ? body.message.trim() : '';
    if (!sampleMessage) {
      return NextResponse.json(
        { error: 'Sample customer message is required.' },
        { status: 400 }
      );
    }

    const agent = await getDecryptedAiAgent(accountId, id, userId);
    if (!agent) {
      return NextResponse.json({ error: 'AI agent not found.' }, { status: 404 });
    }

    const startedAt = Date.now();
    const runtimeConfig = agentToRuntimeAiConfig(agent);
    const knowledge = await retrieveKnowledge(
      accountId,
      runtimeConfig,
      sampleMessage,
      5,
      { agentId: agent.id }
    );
    const handoverTrigger = detectHandoverTrigger(sampleMessage, agent.handover_rules);
    const withinHours = isWithinWorkingHours(agent.working_hours);
    const permittedTools = evaluatePermittedCrmTools(agent.crm_tools_enabled, false);

    const systemPrompt = buildSystemPrompt({
      userPrompt: agent.system_prompt,
      mode: 'auto_reply',
      knowledge,
      language: agent.language,
    });

    const result = await withAiMeteredUsage({
      accountId,
      idempotencyPrefix: `agent-test:${accountId}:${agent.id}:${Date.now()}`,
      boundedTokens: 500,
      fn: () =>
        generateReplyWithAuthorizedTools({
          accountId,
          agentId: agent.id,
          conversationId: 'test-playground',
          inboundMessageId: null,
          config: runtimeConfig,
          systemPrompt,
          messages: [{ role: 'user', content: sampleMessage }],
          dryRun: true,
        }),
    });

    const responseTimeMs = Date.now() - startedAt;

    return NextResponse.json({
      simulated: true,
      whatsappSent: false,
      crmModified: false,
      agent: {
        id: agent.id,
        name: agent.name,
        provider: agent.provider,
        model: agent.model,
        reply_mode: agent.reply_mode,
        is_active: agent.is_active,
      },
      reply: result.text,
      handoff: result.handoff || handoverTrigger.triggered,
      handoverTrigger,
      withinWorkingHours: withinHours,
      referencedKnowledge: knowledge,
      permittedTools,
      executedTools: result.executedTools ?? [],
      usage: result.usage,
      responseTimeMs,
    });
    });
  } catch (err) {
    if (err instanceof AiError) {
      console.error('[AI Agent Test Error]', {
        code: err.code,
        status: err.status,
        message: err.message,
      });
      const fallbackMessage =
        err.code === 'invalid_key'
          ? 'AI provider rejected the configured API key. Please verify the key in AI Agent settings.'
          : err.code === 'rate_limited'
            ? 'AI provider rate limit reached. Please wait a moment and try again.'
            : err.code === 'timeout'
              ? 'AI provider timed out while generating a response. Please try again.'
              : err.code === 'network_error'
                ? 'Could not reach the AI provider endpoint. Check network connectivity and Base URL.'
                : 'AI provider could not complete this request. Please verify the model and tool configuration.';
      const userMessage = err.message?.trim() || fallbackMessage;
      return NextResponse.json(
        { error: userMessage, code: err.code },
        { status: err.status }
      );
    }
    return toErrorResponse(err);
  }
}
