export const QUOTA_KEYS = [
  'employees',
  'admins',
  'managers',
  'whatsapp_accounts',
  'ai_agents',
  'ai_requests',
  'ai_tokens',
  'crm_integrations',
  'api_keys',
  'mcp_connections',
  'broadcast_recipients',
  'storage_mb',
] as const;

export type QuotaKey = (typeof QUOTA_KEYS)[number];

export const PLAN_FEATURE_KEYS = [
  'shared_inbox',
  'whatsapp_coexistence',
  'ai_agents',
  'ai_auto_replies',
  'human_takeover',
  'crm_integrations',
  'mcp_integrations',
  'public_api',
  'voice_calling',
  'broadcasts',
  'workflow_automation',
  'lead_automation',
  'quotation_automation',
  'knowledge_base',
  'advanced_analytics',
  'data_export',
  'custom_permissions',
] as const;

export type PlanFeatureKey = (typeof PLAN_FEATURE_KEYS)[number];

export type LimitMode = 'disabled' | 'limited' | 'unlimited';

export interface LimitSpec {
  mode: LimitMode;
  limit: number | null;
}

export type PlanLimitsMap = Record<QuotaKey, LimitSpec>;
export type PlanFeaturesMap = Record<PlanFeatureKey, boolean>;

export const QUOTA_LABELS: Record<QuotaKey, string> = {
  employees: 'Employees',
  admins: 'Company Admins',
  managers: 'Managers',
  whatsapp_accounts: 'WhatsApp Accounts',
  ai_agents: 'AI Agents',
  ai_requests: 'AI Requests / Period',
  ai_tokens: 'AI Tokens / Period',
  crm_integrations: 'CRM Integrations',
  api_keys: 'API Keys',
  mcp_connections: 'MCP Connections',
  broadcast_recipients: 'Broadcast Recipients / Period',
  storage_mb: 'Storage (MB)',
};

export const PLAN_FEATURE_LABELS: Record<PlanFeatureKey, string> = {
  shared_inbox: 'WhatsApp Shared Inbox',
  whatsapp_coexistence: 'WhatsApp Business Coexistence',
  ai_agents: 'AI Agents',
  ai_auto_replies: 'AI Auto-Replies',
  human_takeover: 'Human Takeover',
  crm_integrations: 'CRM Integrations',
  mcp_integrations: 'MCP Integrations',
  public_api: 'Public API Access',
  voice_calling: 'Voice Calling',
  broadcasts: 'Broadcasts',
  workflow_automation: 'Workflow Automation',
  lead_automation: 'Lead Automation',
  quotation_automation: 'Quotation Automation',
  knowledge_base: 'Knowledge Base',
  advanced_analytics: 'Advanced Analytics',
  data_export: 'Data Export',
  custom_permissions: 'Custom Employee Permissions',
};

/**
 * Strictly validates a limit specification.
 * Missing or invalid values are NEVER treated as unlimited (default to disabled: 0).
 */
export function normalizeLimitSpec(raw: unknown): LimitSpec {
  if (!raw || typeof raw !== 'object') {
    return { mode: 'disabled', limit: 0 };
  }
  const obj = raw as { mode?: unknown; limit?: unknown };
  if (obj.mode === 'unlimited') {
    return { mode: 'unlimited', limit: null };
  }
  if (obj.mode === 'limited') {
    const num = typeof obj.limit === 'number' ? obj.limit : Number(obj.limit);
    if (Number.isFinite(num) && num > 0) {
      return { mode: 'limited', limit: Math.floor(num) };
    }
    return { mode: 'disabled', limit: 0 };
  }
  return { mode: 'disabled', limit: 0 };
}

export function normalizePlanLimits(raw: unknown): PlanLimitsMap {
  const source =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out = {} as PlanLimitsMap;
  for (const key of QUOTA_KEYS) {
    out[key] = normalizeLimitSpec(source[key]);
  }
  return out;
}

export function normalizePlanFeatures(raw: unknown): PlanFeaturesMap {
  const source =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out = {} as PlanFeaturesMap;
  for (const key of PLAN_FEATURE_KEYS) {
    out[key] = source[key] === true;
  }
  return out;
}

export function resolveEffectivePlanTerms(params: {
  planLimits: unknown;
  planFeatures: unknown;
  limitOverrides?: unknown;
  featureOverrides?: unknown;
}) {
  const inheritedLimits = normalizePlanLimits(params.planLimits);
  const inheritedFeatures = normalizePlanFeatures(params.planFeatures);

  const rawLimitOv =
    params.limitOverrides && typeof params.limitOverrides === 'object'
      ? (params.limitOverrides as Record<string, unknown>)
      : {};
  const rawFeatOv =
    params.featureOverrides && typeof params.featureOverrides === 'object'
      ? (params.featureOverrides as Record<string, unknown>)
      : {};

  const effectiveLimits = { ...inheritedLimits };
  const overriddenLimitKeys: QuotaKey[] = [];
  for (const key of QUOTA_KEYS) {
    if (key in rawLimitOv && rawLimitOv[key] !== undefined && rawLimitOv[key] !== null) {
      effectiveLimits[key] = normalizeLimitSpec(rawLimitOv[key]);
      overriddenLimitKeys.push(key);
    }
  }

  const effectiveFeatures = { ...inheritedFeatures };
  const overriddenFeatureKeys: PlanFeatureKey[] = [];
  for (const key of PLAN_FEATURE_KEYS) {
    if (typeof rawFeatOv[key] === 'boolean') {
      effectiveFeatures[key] = rawFeatOv[key] as boolean;
      overriddenFeatureKeys.push(key);
    }
  }

  return {
    inheritedLimits,
    inheritedFeatures,
    effectiveLimits,
    effectiveFeatures,
    overriddenLimitKeys,
    overriddenFeatureKeys,
  };
}
