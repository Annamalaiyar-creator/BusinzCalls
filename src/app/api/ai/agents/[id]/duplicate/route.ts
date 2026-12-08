import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { createAiAgent, getDecryptedAiAgent } from '@/lib/ai/agents';
import { assertFeatureEnabled } from '@/lib/entitlements/quotas';

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { id } = await context.params;
    const { accountId, userId } = await requireRole('admin');
    await assertFeatureEnabled(accountId, 'ai_agents');
    const source = await getDecryptedAiAgent(accountId, id, userId);
    if (!source) {
      return NextResponse.json({ error: 'Source AI agent not found.' }, { status: 404 });
    }

    const copy = await createAiAgent({
      accountId,
      userId,
      name: `${source.name} (Copy)`,
      description: source.description,
      department: source.department,
      provider: source.provider,
      model: source.model,
      baseUrl: source.base_url,
      apiKey: source.apiKey,
      embeddingsApiKey: source.embeddingsApiKey,
      systemPrompt: source.system_prompt,
      language: source.language,
      temperature: source.temperature,
      maxTokens: source.max_tokens,
      contextWindowMessages: source.context_window_messages,
      replyMode: 'disabled', // Safe default on duplicate
      approvedTestNumbers: source.approved_test_numbers,
      autoReplyMaxPerConversation: source.auto_reply_max_per_conversation,
      workingHours: source.working_hours,
      handoverRules: source.handover_rules,
      handoffAgentId: source.handoff_agent_id,
      crmToolsEnabled: source.crm_tools_enabled,
      isActive: false,
      isDefault: false,
    });

    return NextResponse.json({ agent: copy }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
