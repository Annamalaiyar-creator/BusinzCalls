import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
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

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { id } = await context.params;
    const { accountId, userId } = await requireRole('agent');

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

    const result = await generateReplyWithAuthorizedTools({
      accountId,
      agentId: agent.id,
      conversationId: 'test-playground',
      inboundMessageId: null,
      config: runtimeConfig,
      systemPrompt,
      messages: [{ role: 'user', content: sampleMessage }],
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
      usage: result.usage,
      responseTimeMs,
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
