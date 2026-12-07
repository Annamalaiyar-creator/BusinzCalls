import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  assertFeatureEnabled,
  commitResourceReservation,
  releaseResourceReservation,
  reserveResourceQuota,
} from '@/lib/entitlements/quotas';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { withTenantTransaction } from '@/lib/db/pool';
import {
  createAiAgent,
  listAiAgents,
  setAgentAssignment,
  type AssignmentScopeType,
  type MultiAgentReplyMode,
} from '@/lib/ai/agents';
import { CRM_TOOL_DEFINITIONS } from '@/lib/ai/crm-tools';
import type { AiProvider } from '@/lib/ai/types';

export async function GET(request: Request) {
  try {
    const { accountId, userId, role } = await requireRole('agent');
    const url = new URL(request.url);
    const includeArchived = url.searchParams.get('include_archived') === 'true';

    const agents = await listAiAgents(accountId, userId, includeArchived);

    const metrics = await withTenantTransaction({ accountId, userId }, async (client) => {
      const { rows } = await client.query<{
        agent_id: string | null;
        total_events: string;
        sent_count: string;
        handoff_count: string;
        failed_count: string;
        total_tokens: string;
      }>(
        `SELECT agent_id,
                COUNT(*)::text AS total_events,
                COUNT(*) FILTER (WHERE reply_status = 'sent')::text AS sent_count,
                COUNT(*) FILTER (WHERE reply_status = 'handoff')::text AS handoff_count,
                COUNT(*) FILTER (WHERE reply_status = 'failed')::text AS failed_count,
                COALESCE(SUM(total_tokens), 0)::text AS total_tokens
         FROM public.ai_reply_logs
         WHERE account_id = $1
         GROUP BY agent_id`,
        [accountId]
      );
      return rows;
    }).catch(() => []);

    return NextResponse.json({
      role,
      agents,
      metrics,
      crmTools: CRM_TOOL_DEFINITIONS,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }

    const { accountId, userId } = await requireRole('admin');
    await assertFeatureEnabled(accountId, 'ai_agents');
    const agentResv = await reserveResourceQuota({
      accountId,
      resourceKey: 'ai_agents',
    });
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const provider =
      typeof body.provider === 'string' ? (body.provider.trim() as AiProvider) : 'openai';
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    const baseUrl = typeof body.base_url === 'string' ? body.base_url.trim() || null : null;
    const apiKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';

    if (!name || !model || !apiKey) {
      return NextResponse.json(
        { error: 'name, model, and api_key are required.' },
        { status: 400 }
      );
    }
    if (!['openai', 'anthropic', 'openai_compatible'].includes(provider)) {
      return NextResponse.json({ error: 'Unsupported AI provider.' }, { status: 400 });
    }
    if (provider === 'openai_compatible' && !baseUrl) {
      return NextResponse.json(
        { error: 'base_url is required for openai_compatible providers.' },
        { status: 400 }
      );
    }

    const replyMode = (
      typeof body.reply_mode === 'string' &&
      ['disabled', 'test', 'draft', 'live'].includes(body.reply_mode)
        ? body.reply_mode
        : 'disabled'
    ) as MultiAgentReplyMode;

    let created;
    try {
      created = await createAiAgent({
      accountId,
      userId,
      name,
      description: typeof body.description === 'string' ? body.description.trim() || null : null,
      department: typeof body.department === 'string' ? body.department.trim() || null : null,
      provider,
      model,
      baseUrl,
      apiKey,
      embeddingsApiKey:
        typeof body.embeddings_api_key === 'string'
          ? body.embeddings_api_key.trim() || null
          : null,
      systemPrompt:
        typeof body.system_prompt === 'string' ? body.system_prompt : null,
      language: typeof body.language === 'string' ? body.language.trim() || 'auto' : 'auto',
      temperature:
        typeof body.temperature === 'number'
          ? Math.min(2, Math.max(0, body.temperature))
          : 0.4,
      maxTokens:
        typeof body.max_tokens === 'number'
          ? Math.min(4096, Math.max(50, Math.floor(body.max_tokens)))
          : 500,
      contextWindowMessages:
        typeof body.context_window_messages === 'number'
          ? Math.min(50, Math.max(1, Math.floor(body.context_window_messages)))
          : 12,
      replyMode,
      approvedTestNumbers: Array.isArray(body.approved_test_numbers)
        ? body.approved_test_numbers.filter((x): x is string => typeof x === 'string')
        : [],
      autoReplyMaxPerConversation:
        typeof body.auto_reply_max_per_conversation === 'number'
          ? Math.min(20, Math.max(1, Math.floor(body.auto_reply_max_per_conversation)))
          : 3,
      workingHours:
        body.working_hours && typeof body.working_hours === 'object'
          ? (body.working_hours as Record<string, unknown>)
          : undefined,
      handoverRules:
        body.handover_rules && typeof body.handover_rules === 'object'
          ? (body.handover_rules as Record<string, unknown>)
          : undefined,
      handoffAgentId:
        typeof body.handoff_agent_id === 'string' ? body.handoff_agent_id.trim() || null : null,
      crmToolsEnabled:
        body.crm_tools_enabled && typeof body.crm_tools_enabled === 'object'
          ? (body.crm_tools_enabled as Record<string, boolean>)
          : undefined,
      isActive: body.is_active !== false,
      isDefault: body.is_default === true,
    });
      await commitResourceReservation(agentResv.reservationId);
    } catch (createErr) {
      await releaseResourceReservation(agentResv.reservationId);
      throw createErr;
    }

    if (Array.isArray(body.assignments)) {
      for (const a of body.assignments as Array<{ scope_type?: string; scope_id?: string }>) {
        if (
          a?.scope_type &&
          a?.scope_id &&
          ['conversation', 'employee', 'department', 'whatsapp_config', 'workspace'].includes(
            a.scope_type
          )
        ) {
          await setAgentAssignment({
            accountId,
            userId,
            agentId: created.id,
            scopeType: a.scope_type as AssignmentScopeType,
            scopeId: a.scope_id,
          });
        }
      }
    }

    return NextResponse.json({ agent: created }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
