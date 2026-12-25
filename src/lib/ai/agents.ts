import { withTenantTransaction } from '@/lib/db/pool';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import type { AiConfig, AiProvider } from './types';

export type MultiAgentReplyMode = 'disabled' | 'test' | 'draft' | 'live';
export type AssignmentScopeType =
  | 'conversation'
  | 'employee'
  | 'department'
  | 'whatsapp_config'
  | 'workspace';

export interface WorkingHoursConfig {
  enabled?: boolean;
  timezone?: string;
  startHour?: number; // 0-23
  endHour?: number; // 0-23
  days?: number[]; // 0 (Sun) - 6 (Sat)
}

export interface HandoverRulesConfig {
  keywords?: string[];
  handoff_agent_id?: string | null;
  auto_pause_on_takeover?: boolean;
  max_unanswered_repeats?: number;
  /** IDs of other AI agents linked under this primary agent as specialist "minds". */
  mind_agent_ids?: string[];
  /** Trigger keywords that route incoming messages to this agent when linked as a mind. */
  mind_keywords?: string[];
}

export interface SafeAiAgent {
  id: string;
  account_id: string;
  name: string;
  description: string | null;
  department: string | null;
  provider: AiProvider;
  model: string;
  base_url: string | null;
  has_api_key: boolean;
  has_embeddings_key: boolean;
  system_prompt: string | null;
  language: string;
  temperature: number;
  max_tokens: number;
  context_window_messages: number;
  reply_mode: MultiAgentReplyMode;
  approved_test_numbers: string[];
  auto_reply_max_per_conversation: number;
  working_hours: WorkingHoursConfig;
  handover_rules: HandoverRulesConfig;
  handoff_agent_id: string | null;
  crm_tools_enabled: Record<string, boolean>;
  is_active: boolean;
  is_default: boolean;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  assignments?: Array<{
    id: string;
    scope_type: AssignmentScopeType;
    scope_id: string;
    priority: number;
  }>;
  knowledge_document_ids?: string[];
}

export interface DecryptedAiAgent extends SafeAiAgent {
  apiKey: string;
  embeddingsApiKey: string | null;
}

interface AgentDbRow {
  id: string;
  account_id: string;
  name: string;
  description: string | null;
  department: string | null;
  provider: AiProvider;
  model: string;
  base_url: string | null;
  api_key: string;
  embeddings_api_key: string | null;
  system_prompt: string | null;
  language: string;
  temperature: string | number;
  max_tokens: number;
  context_window_messages: number;
  reply_mode: MultiAgentReplyMode;
  approved_test_numbers: string[] | null;
  auto_reply_max_per_conversation: number;
  working_hours: WorkingHoursConfig | null;
  handover_rules: HandoverRulesConfig | null;
  handoff_agent_id: string | null;
  crm_tools_enabled: Record<string, boolean> | null;
  is_active: boolean;
  is_default: boolean;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

function toSafeAgent(row: AgentDbRow): SafeAiAgent {
  return {
    id: row.id,
    account_id: row.account_id,
    name: row.name,
    description: row.description,
    department: row.department,
    provider: row.provider,
    model: row.model,
    base_url: row.base_url,
    has_api_key: Boolean(row.api_key),
    has_embeddings_key: Boolean(row.embeddings_api_key),
    system_prompt: row.system_prompt,
    language: row.language || 'auto',
    temperature: Number(row.temperature ?? 0.4),
    max_tokens: Number(row.max_tokens ?? 500),
    context_window_messages: Number(row.context_window_messages ?? 12),
    reply_mode: row.reply_mode,
    approved_test_numbers: Array.isArray(row.approved_test_numbers)
      ? row.approved_test_numbers
      : [],
    auto_reply_max_per_conversation: row.auto_reply_max_per_conversation,
    working_hours: row.working_hours ?? { enabled: false },
    handover_rules: row.handover_rules ?? { auto_pause_on_takeover: true },
    handoff_agent_id: row.handoff_agent_id,
    crm_tools_enabled: row.crm_tools_enabled ?? {},
    is_active: row.is_active,
    is_default: row.is_default,
    archived_at: row.archived_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function agentToRuntimeAiConfig(agent: DecryptedAiAgent): AiConfig {
  return {
    provider: agent.provider,
    model: agent.model,
    baseUrl: agent.base_url,
    apiKey: agent.apiKey,
    systemPrompt: agent.system_prompt,
    isActive: agent.is_active,
    autoReplyEnabled: agent.reply_mode === 'live' || agent.reply_mode === 'test',
    replyMode: agent.reply_mode === 'draft' ? 'disabled' : agent.reply_mode,
    approvedTestNumbers: agent.approved_test_numbers,
    autoReplyMaxPerConversation: agent.auto_reply_max_per_conversation,
    handoffAgentId: agent.handoff_agent_id ?? agent.handover_rules?.handoff_agent_id ?? null,
    embeddingsApiKey: agent.embeddingsApiKey,
  };
}

export async function listAiAgents(
  accountId: string,
  userId?: string | null,
  includeArchived = false
): Promise<SafeAiAgent[]> {
  return withTenantTransaction({ accountId, userId: userId ?? null }, async (client) => {
    const { rows } = await client.query<AgentDbRow>(
      `SELECT id, account_id, name, description, department, provider, model, base_url,
              api_key, embeddings_api_key, system_prompt, language, temperature,
              max_tokens, context_window_messages, reply_mode, approved_test_numbers,
              auto_reply_max_per_conversation, working_hours, handover_rules,
              handoff_agent_id, crm_tools_enabled, is_active, is_default,
              archived_at::text, created_at::text, updated_at::text
       FROM public.ai_agents
       WHERE account_id = $1
         AND ($2::boolean OR archived_at IS NULL)
       ORDER BY is_default DESC, is_active DESC, created_at ASC`,
      [accountId, includeArchived]
    );

    const { rows: assignRows } = await client.query<{
      id: string;
      agent_id: string;
      scope_type: AssignmentScopeType;
      scope_id: string;
      priority: number;
    }>(
      `SELECT id, agent_id, scope_type, scope_id, priority
       FROM public.ai_agent_assignments
       WHERE account_id = $1
       ORDER BY priority ASC, created_at ASC`,
      [accountId]
    );

    const { rows: linkRows } = await client.query<{
      agent_id: string;
      document_id: string;
    }>(
      `SELECT agent_id, document_id
       FROM public.ai_agent_knowledge_links
       WHERE account_id = $1`,
      [accountId]
    );

    return rows.map((r) => ({
      ...toSafeAgent(r),
      assignments: assignRows
        .filter((a) => a.agent_id === r.id)
        .map((a) => ({
          id: a.id,
          scope_type: a.scope_type,
          scope_id: a.scope_id,
          priority: a.priority,
        })),
      knowledge_document_ids: linkRows
        .filter((l) => l.agent_id === r.id)
        .map((l) => l.document_id),
    }));
  });
}

export async function getDecryptedAiAgent(
  accountId: string,
  agentId: string,
  userId?: string | null
): Promise<DecryptedAiAgent | null> {
  return withTenantTransaction({ accountId, userId: userId ?? null }, async (client) => {
    const { rows } = await client.query<AgentDbRow>(
      `SELECT id, account_id, name, description, department, provider, model, base_url,
              api_key, embeddings_api_key, system_prompt, language, temperature,
              max_tokens, context_window_messages, reply_mode, approved_test_numbers,
              auto_reply_max_per_conversation, working_hours, handover_rules,
              handoff_agent_id, crm_tools_enabled, is_active, is_default,
              archived_at::text, created_at::text, updated_at::text
       FROM public.ai_agents
       WHERE id = $1 AND account_id = $2
       LIMIT 1`,
      [agentId, accountId]
    );
    const row = rows[0];
    if (!row) return null;
    const safe = toSafeAgent(row);
    const { rows: linkRows } = await client.query<{ document_id: string }>(
      `SELECT document_id FROM public.ai_agent_knowledge_links WHERE agent_id = $1 AND account_id = $2`,
      [agentId, accountId]
    );
    return {
      ...safe,
      knowledge_document_ids: linkRows.map((l) => l.document_id),
      apiKey: decrypt(row.api_key),
      embeddingsApiKey: row.embeddings_api_key ? decrypt(row.embeddings_api_key) : null,
    };
  });
}

export async function createAiAgent(params: {
  accountId: string;
  userId: string;
  name: string;
  description?: string | null;
  department?: string | null;
  provider: AiProvider;
  model: string;
  baseUrl?: string | null;
  apiKey: string;
  embeddingsApiKey?: string | null;
  systemPrompt?: string | null;
  language?: string;
  temperature?: number;
  maxTokens?: number;
  contextWindowMessages?: number;
  replyMode?: MultiAgentReplyMode;
  approvedTestNumbers?: string[];
  autoReplyMaxPerConversation?: number;
  workingHours?: WorkingHoursConfig;
  handoverRules?: HandoverRulesConfig;
  handoffAgentId?: string | null;
  crmToolsEnabled?: Record<string, boolean>;
  isActive?: boolean;
  isDefault?: boolean;
}): Promise<SafeAiAgent> {
  return withTenantTransaction({ accountId: params.accountId, userId: params.userId }, async (client) => {
    if (params.isDefault) {
      await client.query(
        `UPDATE public.ai_agents SET is_default = false WHERE account_id = $1 AND is_default = true`,
        [params.accountId]
      );
    }

    const { rows } = await client.query<AgentDbRow>(
      `INSERT INTO public.ai_agents (
         account_id, created_by, name, description, department, provider, model, base_url,
         api_key, embeddings_api_key, system_prompt, language, temperature, max_tokens,
         context_window_messages, reply_mode, approved_test_numbers,
         auto_reply_max_per_conversation, working_hours, handover_rules,
         handoff_agent_id, crm_tools_enabled, is_active, is_default
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8,
         $9, $10, $11, $12, $13, $14,
         $15, $16, $17,
         $18, $19::jsonb, $20::jsonb,
         $21, $22::jsonb, $23, $24
       )
       RETURNING id, account_id, name, description, department, provider, model, base_url,
                 api_key, embeddings_api_key, system_prompt, language, temperature,
                 max_tokens, context_window_messages, reply_mode, approved_test_numbers,
                 auto_reply_max_per_conversation, working_hours, handover_rules,
                 handoff_agent_id, crm_tools_enabled, is_active, is_default,
                 archived_at::text, created_at::text, updated_at::text`,
      [
        params.accountId,
        params.userId,
        params.name.trim(),
        params.description ?? null,
        params.department?.trim() || null,
        params.provider,
        params.model.trim(),
        params.baseUrl?.trim() || null,
        encrypt(params.apiKey.trim()),
        params.embeddingsApiKey?.trim() ? encrypt(params.embeddingsApiKey.trim()) : null,
        params.systemPrompt ?? null,
        params.language || 'auto',
        params.temperature ?? 0.4,
        params.maxTokens ?? 500,
        params.contextWindowMessages ?? 12,
        params.replyMode ?? 'disabled',
        params.approvedTestNumbers ?? [],
        params.autoReplyMaxPerConversation ?? 3,
        JSON.stringify(params.workingHours ?? { enabled: false }),
        JSON.stringify(
          params.handoverRules ?? {
            keywords: ['human', 'agent', 'complaint', 'dispute', 'refund'],
            auto_pause_on_takeover: true,
          }
        ),
        params.handoffAgentId ?? null,
        JSON.stringify(params.crmToolsEnabled ?? {}),
        params.isActive ?? true,
        params.isDefault ?? false,
      ]
    );

    const created = rows[0];
    if (params.isDefault) {
      await client.query(
        `INSERT INTO public.ai_agent_assignments (account_id, agent_id, scope_type, scope_id, priority)
         VALUES ($1, $2, 'workspace', 'default', 500)
         ON CONFLICT (account_id, scope_type, scope_id) DO UPDATE
           SET agent_id = EXCLUDED.agent_id, updated_at = now()`,
        [params.accountId, created.id]
      );
    }

    return toSafeAgent(created);
  });
}

export async function archiveAiAgent(
  accountId: string,
  userId: string,
  agentId: string
): Promise<boolean> {
  return withTenantTransaction({ accountId, userId }, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE public.ai_agents
       SET is_active = false,
           is_default = false,
           reply_mode = 'disabled',
           archived_at = COALESCE(archived_at, now()),
           updated_at = now()
       WHERE id = $1 AND account_id = $2`,
      [agentId, accountId]
    );
    if ((rowCount ?? 0) > 0) {
      await client.query(
        `DELETE FROM public.ai_agent_assignments WHERE account_id = $1 AND agent_id = $2`,
        [accountId, agentId]
      );
      return true;
    }
    return false;
  });
}

export async function setAgentAssignment(params: {
  accountId: string;
  userId: string;
  agentId: string;
  scopeType: AssignmentScopeType;
  scopeId: string;
}): Promise<void> {
  const priorityMap: Record<AssignmentScopeType, number> = {
    conversation: 100,
    employee: 200,
    department: 300,
    whatsapp_config: 400,
    workspace: 500,
  };
  await withTenantTransaction({ accountId: params.accountId, userId: params.userId }, async (client) => {
    // Ensure agent belongs to this workspace and is not archived
    const { rows: ag } = await client.query<{ id: string }>(
      `SELECT id FROM public.ai_agents
       WHERE id = $1 AND account_id = $2 AND archived_at IS NULL
       LIMIT 1`,
      [params.agentId, params.accountId]
    );
    if (ag.length === 0) {
      throw new Error('AI agent not found in this workspace.');
    }

    await client.query(
      `INSERT INTO public.ai_agent_assignments (account_id, agent_id, scope_type, scope_id, priority)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (account_id, scope_type, scope_id) DO UPDATE
         SET agent_id = EXCLUDED.agent_id,
             priority = EXCLUDED.priority,
             updated_at = now()`,
      [
        params.accountId,
        params.agentId,
        params.scopeType,
        params.scopeId.trim(),
        priorityMap[params.scopeType],
      ]
    );

    if (params.scopeType === 'conversation') {
      await client.query(
        `UPDATE public.conversations SET ai_agent_id = $1 WHERE id = $2 AND account_id = $3`,
        [params.agentId, params.scopeId.trim(), params.accountId]
      );
    }
  });
}

export type RoutingReason =
  | 'conversation_assignment'
  | 'employee_assignment'
  | 'department_assignment'
  | 'connection_assignment'
  | 'workspace_default';

function scoreAgentMindMatch(agent: AgentDbRow, inboundText: string): number {
  const hay = inboundText.toLowerCase();
  if (!hay.trim()) return 0;
  let score = 0;

  const explicitKeywords = agent.handover_rules?.mind_keywords ?? [];
  for (const kw of explicitKeywords) {
    const clean = kw.trim().toLowerCase();
    if (clean && hay.includes(clean)) score += 10;
  }

  const metaWords = [agent.name, agent.department ?? '', agent.description ?? '']
    .join(' ')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4);

  for (const w of new Set(metaWords)) {
    if (hay.includes(w)) score += 2;
  }

  return score;
}

async function resolveLinkedMindIfBetter(
  client: import('pg').PoolClient,
  accountId: string,
  primary: AgentDbRow,
  inboundText?: string | null
): Promise<AgentDbRow> {
  const mindIds = (primary.handover_rules?.mind_agent_ids ?? []).filter(
    (id) => typeof id === 'string' && id.trim() && id !== primary.id
  );
  if (mindIds.length === 0 || !inboundText?.trim()) return primary;

  const { rows: mindRows } = await client.query<AgentDbRow>(
    `SELECT id, account_id, name, description, department, provider, model, base_url,
            api_key, embeddings_api_key, system_prompt, language, temperature,
            max_tokens, context_window_messages, reply_mode, approved_test_numbers,
            auto_reply_max_per_conversation, working_hours, handover_rules,
            handoff_agent_id, crm_tools_enabled, is_active, is_default,
            archived_at::text, created_at::text, updated_at::text
     FROM public.ai_agents
     WHERE account_id = $1
       AND id = ANY($2::uuid[])
       AND archived_at IS NULL
       AND is_active = true`,
    [accountId, mindIds]
  );
  if (mindRows.length === 0) return primary;

  let bestRow = primary;
  let bestScore = scoreAgentMindMatch(primary, inboundText);
  for (const mind of mindRows) {
    const sc = scoreAgentMindMatch(mind, inboundText);
    if (sc > bestScore && sc >= 2) {
      bestScore = sc;
      bestRow = mind;
    }
  }
  return bestRow;
}

export async function resolveAiAgentForInbound(params: {
  accountId: string;
  conversationId: string;
  whatsappConfigId?: string | null;
  assignedEmployeeId?: string | null;
  department?: string | null;
  inboundText?: string | null;
}): Promise<{ agent: DecryptedAiAgent; routingReason: RoutingReason } | null> {
  try {
    return await withTenantTransaction({ accountId: params.accountId }, async (client) => {
      const candidates: Array<{
        scopeType: AssignmentScopeType;
        scopeId: string;
        reason: RoutingReason;
      }> = [];

      candidates.push({
        scopeType: 'conversation',
        scopeId: params.conversationId,
        reason: 'conversation_assignment',
      });
      if (params.assignedEmployeeId) {
        candidates.push({
          scopeType: 'employee',
          scopeId: params.assignedEmployeeId,
          reason: 'employee_assignment',
        });
      }
      if (params.department?.trim()) {
        candidates.push({
          scopeType: 'department',
          scopeId: params.department.trim(),
          reason: 'department_assignment',
        });
      }
      if (params.whatsappConfigId) {
        candidates.push({
          scopeType: 'whatsapp_config',
          scopeId: params.whatsappConfigId,
          reason: 'connection_assignment',
        });
      }
      candidates.push({
        scopeType: 'workspace',
        scopeId: 'default',
        reason: 'workspace_default',
      });

      // Check direct conversations.ai_agent_id override + employee/department/connection context
      const { rows: convRows } = await client.query<{
        ai_agent_id: string | null;
        assigned_agent_id: string | null;
        department: string | null;
        whatsapp_config_id: string | null;
      }>(
        `SELECT ai_agent_id, assigned_agent_id, department, whatsapp_config_id
         FROM public.conversations
         WHERE id = $1 AND account_id = $2
         LIMIT 1`,
        [params.conversationId, params.accountId]
      );
      const convMeta = convRows[0];
      const directConvAgentId = convMeta?.ai_agent_id ?? null;
      const effectiveEmployeeId = params.assignedEmployeeId ?? convMeta?.assigned_agent_id ?? null;
      const effectiveDepartment = params.department ?? convMeta?.department ?? null;
      const effectiveWaConfigId = params.whatsappConfigId ?? convMeta?.whatsapp_config_id ?? null;

      // Rebuild candidates with conversation's employee/department/connection context
      candidates.length = 0;
      candidates.push({
        scopeType: 'conversation',
        scopeId: params.conversationId,
        reason: 'conversation_assignment',
      });
      if (effectiveEmployeeId) {
        candidates.push({
          scopeType: 'employee',
          scopeId: effectiveEmployeeId,
          reason: 'employee_assignment',
        });
      }
      if (effectiveDepartment?.trim()) {
        candidates.push({
          scopeType: 'department',
          scopeId: effectiveDepartment.trim(),
          reason: 'department_assignment',
        });
      }
      if (effectiveWaConfigId) {
        candidates.push({
          scopeType: 'whatsapp_config',
          scopeId: effectiveWaConfigId,
          reason: 'connection_assignment',
        });
      }
      candidates.push({
        scopeType: 'workspace',
        scopeId: 'default',
        reason: 'workspace_default',
      });

      if (directConvAgentId) {
        const { rows: directRows } = await client.query<AgentDbRow>(
          `SELECT id, account_id, name, description, department, provider, model, base_url,
                  api_key, embeddings_api_key, system_prompt, language, temperature,
                  max_tokens, context_window_messages, reply_mode, approved_test_numbers,
                  auto_reply_max_per_conversation, working_hours, handover_rules,
                  handoff_agent_id, crm_tools_enabled, is_active, is_default,
                  archived_at::text, created_at::text, updated_at::text
           FROM public.ai_agents
           WHERE id = $1 AND account_id = $2 AND archived_at IS NULL
           LIMIT 1`,
          [directConvAgentId, params.accountId]
        );
        const directAgent = directRows[0];
        if (directAgent) {
          if (!directAgent.is_active || directAgent.reply_mode === 'disabled') {
            // Never fall back when an explicitly assigned conversation agent is disabled
            return null;
          }
          const safe = toSafeAgent(directAgent);
          return {
            agent: {
              ...safe,
              apiKey: decrypt(directAgent.api_key),
              embeddingsApiKey: directAgent.embeddings_api_key
                ? decrypt(directAgent.embeddings_api_key)
                : null,
            },
            routingReason: 'conversation_assignment',
          };
        }
      }

      for (const c of candidates) {
        const { rows } = await client.query<AgentDbRow>(
          `SELECT a.id, a.account_id, a.name, a.description, a.department, a.provider, a.model, a.base_url,
                  a.api_key, a.embeddings_api_key, a.system_prompt, a.language, a.temperature,
                  a.max_tokens, a.context_window_messages, a.reply_mode, a.approved_test_numbers,
                  a.auto_reply_max_per_conversation, a.working_hours, a.handover_rules,
                  a.handoff_agent_id, a.crm_tools_enabled, a.is_active, a.is_default,
                  a.archived_at::text, a.created_at::text, a.updated_at::text
           FROM public.ai_agent_assignments s
           JOIN public.ai_agents a ON a.id = s.agent_id AND a.account_id = s.account_id
           WHERE s.account_id = $1
             AND s.scope_type = $2
             AND s.scope_id = $3
             AND a.archived_at IS NULL
             AND a.is_active = true
           LIMIT 1`,
          [params.accountId, c.scopeType, c.scopeId]
        );
        if (rows[0]) {
          const r = await resolveLinkedMindIfBetter(
            client,
            params.accountId,
            rows[0],
            params.inboundText
          );
          const safe = toSafeAgent(r);
          return {
            agent: {
              ...safe,
              apiKey: decrypt(r.api_key),
              embeddingsApiKey: r.embeddings_api_key
                ? decrypt(r.embeddings_api_key)
                : null,
            },
            routingReason: c.reason,
          };
        }
      }

      // Final fallback: workspace default flag
      const { rows: defRows } = await client.query<AgentDbRow>(
        `SELECT id, account_id, name, description, department, provider, model, base_url,
                api_key, embeddings_api_key, system_prompt, language, temperature,
                max_tokens, context_window_messages, reply_mode, approved_test_numbers,
                auto_reply_max_per_conversation, working_hours, handover_rules,
                handoff_agent_id, crm_tools_enabled, is_active, is_default,
                archived_at::text, created_at::text, updated_at::text
         FROM public.ai_agents
         WHERE account_id = $1 AND is_default = true AND is_active = true AND archived_at IS NULL
         LIMIT 1`,
        [params.accountId]
      );
      if (defRows[0]) {
        const r = await resolveLinkedMindIfBetter(
          client,
          params.accountId,
          defRows[0],
          params.inboundText
        );
        const safe = toSafeAgent(r);
        return {
          agent: {
            ...safe,
            apiKey: decrypt(r.api_key),
            embeddingsApiKey: r.embeddings_api_key
              ? decrypt(r.embeddings_api_key)
              : null,
          },
          routingReason: 'workspace_default',
        };
      }

      return null;
    });
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === '42P01') return null; // Pre-0012 database fallback
    throw err;
  }
}

export function isWithinWorkingHours(
  wh: WorkingHoursConfig | null | undefined,
  now = new Date()
): boolean {
  if (!wh || !wh.enabled) return true;
  const tz = wh.timezone || 'UTC';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      weekday: 'short',
      hour: 'numeric',
      hour12: false,
    }).formatToParts(now);
    const weekdayStr = parts.find((p) => p.type === 'weekday')?.value ?? '';
    const hourStr = parts.find((p) => p.type === 'hour')?.value ?? '0';
    const dayMap: Record<string, number> = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
    };
    const day = dayMap[weekdayStr] ?? now.getUTCDay();
    const hour = Number(hourStr) % 24;

    if (Array.isArray(wh.days) && wh.days.length > 0 && !wh.days.includes(day)) {
      return false;
    }
    if (typeof wh.startHour === 'number' && typeof wh.endHour === 'number') {
      if (wh.startHour <= wh.endHour) {
        return hour >= wh.startHour && hour < wh.endHour;
      }
      return hour >= wh.startHour || hour < wh.endHour;
    }
    return true;
  } catch {
    return true;
  }
}

const DEFAULT_ESCALATION_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\b(talk to (a )?human|real person|speak to (someone|agent|manager)|human agent)\b/i, reason: 'customer_requested_human' },
  { pattern: /\b(complaint|terrible|worst service|cheated|fraud|scam)\b/i, reason: 'complaint' },
  { pattern: /\b(payment dispute|chargeback|unauthorized charge|double charged|refund)\b/i, reason: 'payment_dispute' },
];

export function detectHandoverTrigger(
  messageText: string,
  rules?: HandoverRulesConfig | null
): { triggered: boolean; reason: string | null } {
  const text = messageText.trim();
  if (!text) return { triggered: false, reason: null };

  for (const item of DEFAULT_ESCALATION_PATTERNS) {
    if (item.pattern.test(text)) {
      return { triggered: true, reason: item.reason };
    }
  }

  for (const kw of rules?.keywords ?? []) {
    const k = kw.trim().toLowerCase();
    if (k && text.toLowerCase().includes(k)) {
      return { triggered: true, reason: `keyword:${k}` };
    }
  }

  return { triggered: false, reason: null };
}

export async function resumeConversationAi(params: {
  accountId: string;
  conversationId: string;
  userId: string;
}): Promise<boolean> {
  return withTenantTransaction({ accountId: params.accountId, userId: params.userId }, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE public.conversations
       SET ai_autoreply_disabled = false,
           ai_handover_reason = NULL,
           updated_at = now()
       WHERE id = $1 AND account_id = $2`,
      [params.conversationId, params.accountId]
    );
    return (rowCount ?? 0) > 0;
  });
}
