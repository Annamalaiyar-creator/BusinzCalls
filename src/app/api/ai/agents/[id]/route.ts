import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { withTenantTransaction } from '@/lib/db/pool';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  assertFeatureEnabled,
  commitResourceReservation,
  releaseResourceReservation,
  reserveResourceQuota,
} from '@/lib/entitlements/quotas';
import {
  archiveAiAgent,
  getDecryptedAiAgent,
  setAgentAssignment,
  type AssignmentScopeType,
} from '@/lib/ai/agents';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const { accountId, userId } = await requireRole('agent');
    const agent = await getDecryptedAiAgent(accountId, id, userId);
    if (!agent) {
      return NextResponse.json({ error: 'AI agent not found.' }, { status: 404 });
    }
    const { apiKey: _k, embeddingsApiKey: _ek, ...safe } = agent;
    void _k;
    void _ek;
    return NextResponse.json({ agent: safe });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(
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
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    if (
      'provider' in body &&
      body.provider !== 'openai' &&
      body.provider !== 'anthropic' &&
      body.provider !== 'openai_compatible'
    ) {
      return NextResponse.json(
        { error: 'Invalid provider. Must be openai, anthropic, or openai_compatible.' },
        { status: 400 }
      );
    }

    if (
      'model' in body &&
      (typeof body.model !== 'string' || !body.model.trim())
    ) {
      return NextResponse.json(
        { error: 'Model is required and cannot be blank.' },
        { status: 400 }
      );
    }

    let agentResvId: string | null = null;
    if (body.is_active === true) {
      const currentlyActive = await withTenantTransaction({ accountId, userId }, async (client) => {
        const r = await client.query<{ is_active: boolean }>(
          `SELECT is_active FROM public.ai_agents WHERE id = $1 AND account_id = $2 LIMIT 1`,
          [id, accountId]
        );
        return r.rows[0]?.is_active ?? null;
      });
      if (currentlyActive === false) {
        const resv = await reserveResourceQuota({ accountId, resourceKey: 'ai_agents' });
        agentResvId = resv.reservationId;
      }
    }

    try {

    const updated = await withTenantTransaction({ accountId, userId }, async (client) => {
      const { rows: existing } = await client.query<{ id: string }>(
        `SELECT id FROM public.ai_agents WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [id, accountId]
      );
      if (existing.length === 0) return null;

      if (body.is_default === true) {
        await client.query(
          `UPDATE public.ai_agents SET is_default = false WHERE account_id = $1 AND id <> $2`,
          [accountId, id]
        );
      }

      const rawApiKey =
        typeof body.api_key === 'string' && body.api_key.trim() && !body.api_key.includes('••')
          ? encrypt(body.api_key.trim())
          : null;

      await client.query(
        `UPDATE public.ai_agents
         SET name = COALESCE($3, name),
             description = CASE WHEN $4::boolean THEN $5 ELSE description END,
             department = CASE WHEN $6::boolean THEN $7 ELSE department END,
             provider = COALESCE($8, provider),
             model = COALESCE($9, model),
             base_url = CASE WHEN $10::boolean THEN $11 ELSE base_url END,
             api_key = COALESCE($12, api_key),
             system_prompt = CASE WHEN $13::boolean THEN $14 ELSE system_prompt END,
             language = COALESCE($15, language),
             temperature = COALESCE($16, temperature),
             max_tokens = COALESCE($17, max_tokens),
             context_window_messages = COALESCE($18, context_window_messages),
             reply_mode = COALESCE($19, reply_mode),
             approved_test_numbers = COALESCE($20, approved_test_numbers),
             auto_reply_max_per_conversation = COALESCE($21, auto_reply_max_per_conversation),
             working_hours = COALESCE($22::jsonb, working_hours),
             handover_rules = COALESCE($23::jsonb, handover_rules),
             handoff_agent_id = CASE WHEN $24::boolean THEN $25 ELSE handoff_agent_id END,
             crm_tools_enabled = COALESCE($26::jsonb, crm_tools_enabled),
             is_active = COALESCE($27, is_active),
             is_default = COALESCE($28, is_default),
             updated_at = now()
         WHERE id = $1 AND account_id = $2`,
        [
          id,
          accountId,
          typeof body.name === 'string' ? body.name.trim() || null : null,
          'description' in body,
          typeof body.description === 'string' ? body.description.trim() || null : null,
          'department' in body,
          typeof body.department === 'string' ? body.department.trim() || null : null,
          typeof body.provider === 'string' ? body.provider.trim() || null : null,
          typeof body.model === 'string' ? body.model.trim() || null : null,
          'base_url' in body,
          typeof body.base_url === 'string' ? body.base_url.trim() || null : null,
          rawApiKey,
          'system_prompt' in body,
          typeof body.system_prompt === 'string' ? body.system_prompt : null,
          typeof body.language === 'string' ? body.language.trim() || null : null,
          typeof body.temperature === 'number' ? Math.min(2, Math.max(0, body.temperature)) : null,
          typeof body.max_tokens === 'number'
            ? Math.min(4096, Math.max(50, Math.floor(body.max_tokens)))
            : null,
          typeof body.context_window_messages === 'number'
            ? Math.min(50, Math.max(1, Math.floor(body.context_window_messages)))
            : null,
          typeof body.reply_mode === 'string' &&
          ['disabled', 'test', 'draft', 'live'].includes(body.reply_mode)
            ? body.reply_mode
            : null,
          Array.isArray(body.approved_test_numbers)
            ? body.approved_test_numbers.filter((x): x is string => typeof x === 'string')
            : null,
          typeof body.auto_reply_max_per_conversation === 'number'
            ? Math.min(20, Math.max(1, Math.floor(body.auto_reply_max_per_conversation)))
            : null,
          body.working_hours && typeof body.working_hours === 'object'
            ? JSON.stringify(body.working_hours)
            : null,
          body.handover_rules && typeof body.handover_rules === 'object'
            ? JSON.stringify(body.handover_rules)
            : null,
          'handoff_agent_id' in body,
          typeof body.handoff_agent_id === 'string' ? body.handoff_agent_id.trim() || null : null,
          body.crm_tools_enabled && typeof body.crm_tools_enabled === 'object'
            ? JSON.stringify(body.crm_tools_enabled)
            : null,
          typeof body.is_active === 'boolean' ? body.is_active : null,
          typeof body.is_default === 'boolean' ? body.is_default : null,
        ]
      );

      if (Array.isArray(body.knowledge_document_ids)) {
        await client.query(
          `DELETE FROM public.ai_agent_knowledge_links WHERE account_id = $1 AND agent_id = $2`,
          [accountId, id]
        );
        for (const docId of body.knowledge_document_ids) {
          if (typeof docId === 'string' && docId.trim()) {
            await client.query(
              `INSERT INTO public.ai_agent_knowledge_links (account_id, agent_id, document_id)
               SELECT $1, $2, d.id FROM public.ai_knowledge_documents d
               WHERE d.id = $3 AND d.account_id = $1
               ON CONFLICT (agent_id, document_id) DO NOTHING`,
              [accountId, id, docId.trim()]
            );
          }
        }
      }

      if (Array.isArray(body.assignments)) {
        await client.query(
          `DELETE FROM public.ai_agent_assignments WHERE account_id = $1 AND agent_id = $2`,
          [accountId, id]
        );
      }

      return true;
    });

    if (!updated) {
      if (agentResvId) await releaseResourceReservation(agentResvId);
      return NextResponse.json({ error: 'AI agent not found.' }, { status: 404 });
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
            agentId: id,
            scopeType: a.scope_type as AssignmentScopeType,
            scopeId: a.scope_id,
          });
        }
      }
    }

    if (agentResvId) await commitResourceReservation(agentResvId);

    const refreshed = await getDecryptedAiAgent(accountId, id, userId);
    if (!refreshed) {
      return NextResponse.json({ error: 'AI agent not found.' }, { status: 404 });
    }
    const { apiKey: _k, embeddingsApiKey: _ek, ...safe } = refreshed;
    void _k;
    void _ek;
    return NextResponse.json({ ok: true, agent: safe });
    } catch (innerErr) {
      if (agentResvId) await releaseResourceReservation(agentResvId);
      throw innerErr;
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * Soft-archive only: never hard-delete agents referenced by conversations or audit logs.
 */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { id } = await context.params;
    const { accountId, userId } = await requireRole('admin');
    const archived = await archiveAiAgent(accountId, userId, id);
    if (!archived) {
      return NextResponse.json({ error: 'AI agent not found.' }, { status: 404 });
    }
    return NextResponse.json({ ok: true, archived: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
