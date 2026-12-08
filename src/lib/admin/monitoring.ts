import { checkDbHealth } from '@/lib/db/pool';
import {
  recordPlatformAuditLog,
  withPlatformAdminContext,
  type PlatformAdminContext,
} from './auth';
import {
  getOrCreateBillingPeriod,
  getResourceUsageSnapshot,
  resolveCompanyPlanTerms,
} from '@/lib/entitlements/quotas';
import {
  resolveUtcDateRange,
  sanitizeCsvCell,
  type ResolvedDateRange,
} from '@/lib/monitoring/date-ranges';

export type MonitoringReportType =
  | 'company_usage'
  | 'subscription_usage'
  | 'ai_usage'
  | 'whatsapp_usage'
  | 'api_usage'
  | 'integration_failures'
  | 'platform_activity';

export interface AiPricingRow {
  id: string;
  provider: string;
  model: string;
  input_price_per_1m: number;
  output_price_per_1m: number;
  currency: string;
  pricing_version: number;
  effective_from: string;
}

const DEFAULT_FALLBACK_PRICING = {
  inputPricePer1m: 0.5,
  outputPricePer1m: 1.5,
  currency: 'USD',
  pricingVersion: 0,
};

let healthCache: { expiresAt: number; payload: SystemHealthSnapshot } | null = null;

export interface SystemHealthSnapshot {
  status: 'healthy' | 'degraded';
  checkedAt: string;
  db: { ok: boolean; latencyMs: number };
  webhooks24h: { total: number; failed: number };
  ai24h: { sent: number; failed: number };
  queues: {
    automationPending: number;
    automationFailed: number;
    aiQueued: number;
    integrationSyncPending: number;
    integrationSyncFailed: number;
  };
  storage: { totalFiles: number; totalMb: number };
  recentAlerts: Array<{
    id: string;
    scope_key: string;
    account_id: string | null;
    alert_key: string;
    severity: string;
    title: string;
    dispatched_at: string;
  }>;
}

export async function listAiProviderPricing(): Promise<AiPricingRow[]> {
  return withPlatformAdminContext(async (client) => {
    const res = await client.query<{
      id: string;
      provider: string;
      model: string;
      input_price_per_1m: string;
      output_price_per_1m: string;
      currency: string;
      pricing_version: number;
      effective_from: string;
    }>(
      `SELECT id, provider, model, input_price_per_1m::text, output_price_per_1m::text,
              currency, pricing_version, effective_from::text
       FROM public.ai_provider_pricing
       WHERE is_active = true
       ORDER BY provider ASC, model ASC, pricing_version DESC`
    );
    return res.rows.map((r) => ({
      ...r,
      input_price_per_1m: Number(r.input_price_per_1m),
      output_price_per_1m: Number(r.output_price_per_1m),
    }));
  });
}

export async function upsertAiProviderPricing(input: {
  provider: string;
  model: string;
  inputPricePer1m: number;
  outputPricePer1m: number;
  currency?: string;
  admin: PlatformAdminContext;
  ipAddress?: string | null;
}) {
  const provider = input.provider.trim().toLowerCase();
  const model = input.model.trim();
  if (!provider || !model) {
    throw new Error('Provider and model are required');
  }

  return withPlatformAdminContext(async (client) => {
    const maxRes = await client.query<{ max_ver: number }>(
      `SELECT COALESCE(MAX(pricing_version), 0)::int AS max_ver
       FROM public.ai_provider_pricing
       WHERE provider = $1 AND model = $2`,
      [provider, model]
    );
    const nextVersion = (maxRes.rows[0]?.max_ver ?? 0) + 1;

    await client.query(
      `UPDATE public.ai_provider_pricing
       SET is_active = false
       WHERE provider = $1 AND model = $2 AND is_active = true`,
      [provider, model]
    );

    const ins = await client.query<{ id: string }>(
      `INSERT INTO public.ai_provider_pricing (
         provider, model, input_price_per_1m, output_price_per_1m, currency,
         pricing_version, is_active, created_by_admin_id
       ) VALUES ($1, $2, $3, $4, $5, $6, true, $7)
       RETURNING id`,
      [
        provider,
        model,
        Math.max(0, input.inputPricePer1m),
        Math.max(0, input.outputPricePer1m),
        (input.currency || 'USD').trim().toUpperCase(),
        nextVersion,
        input.admin.adminId,
      ]
    );

    await recordPlatformAuditLog({
      adminId: input.admin.adminId,
      adminEmail: input.admin.email,
      action: 'admin.ai_pricing_updated',
      targetType: 'ai_provider_pricing',
      targetId: ins.rows[0].id,
      ipAddress: input.ipAddress ?? null,
      details: {
        provider,
        model,
        pricingVersion: nextVersion,
        inputPricePer1m: input.inputPricePer1m,
        outputPricePer1m: input.outputPricePer1m,
      },
      client,
    });

    return { id: ins.rows[0].id, pricingVersion: nextVersion };
  });
}

export async function getPlatformMonitoringOverview(params?: {
  range?: ResolvedDateRange;
  companyId?: string | null;
}) {
  const range = params?.range ?? resolveUtcDateRange({ preset: 'last_30d' });
  const companyId = params?.companyId?.trim() || null;

  const [health, pricingRows, data] = await Promise.all([
    checkDbHealth(),
    listAiProviderPricing().catch(() => [] as AiPricingRow[]),
    withPlatformAdminContext(async (client) => {
      const acctFilter = companyId ? 'WHERE id = $3' : '';
      const acctParams = companyId
        ? [range.startIso, range.endIso, companyId]
        : [range.startIso, range.endIso];

      const acctRes = await client.query<{
        total_companies: number;
        active_companies: number;
        trial_companies: number;
        expired_trials: number;
        suspended_companies: number;
        cancelled_companies: number;
        new_in_period: number;
      }>(
        `SELECT
           COUNT(*)::int AS total_companies,
           COUNT(*) FILTER (WHERE status = 'active')::int AS active_companies,
           COUNT(*) FILTER (
             WHERE status = 'trial' AND (trial_ends_at IS NULL OR trial_ends_at > now())
           )::int AS trial_companies,
           COUNT(*) FILTER (
             WHERE status = 'trial' AND trial_ends_at IS NOT NULL AND trial_ends_at <= now()
           )::int AS expired_trials,
           COUNT(*) FILTER (WHERE status = 'suspended')::int AS suspended_companies,
           COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled_companies,
           COUNT(*) FILTER (WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz)::int AS new_in_period
         FROM public.accounts
         ${acctFilter}`,
        acctParams
      );

      const empWhere = companyId ? 'WHERE account_id = $1' : '';
      const empParams = companyId ? [companyId] : [];
      const userRes = await client.query<{
        total_users: number;
        active_employees: number;
        owners: number;
        admins: number;
        managers: number;
        employees: number;
        recently_active: number;
        pending_invitations: number;
      }>(
        `SELECT
           (SELECT COUNT(*)::int FROM public.users) AS total_users,
           (SELECT COUNT(*)::int FROM public.workspace_employees ${empWhere ? `${empWhere} AND is_active = true` : 'WHERE is_active = true'}) AS active_employees,
           (SELECT COUNT(*)::int FROM public.workspace_employees ${empWhere ? `${empWhere} AND role = 'owner'` : "WHERE role = 'owner'"}) AS owners,
           (SELECT COUNT(*)::int FROM public.workspace_employees ${empWhere ? `${empWhere} AND role = 'admin'` : "WHERE role = 'admin'"}) AS admins,
           (SELECT COUNT(*)::int FROM public.workspace_employees ${empWhere ? `${empWhere} AND role = 'manager'` : "WHERE role = 'manager'"}) AS managers,
           (SELECT COUNT(*)::int FROM public.workspace_employees ${empWhere ? `${empWhere} AND role = 'employee'` : "WHERE role = 'employee'"}) AS employees,
           (SELECT COUNT(DISTINCT user_id)::int FROM public.user_sessions WHERE last_seen_at >= now() - interval '24 hours' AND revoked_at IS NULL ${companyId ? 'AND account_id = $1' : ''}) AS recently_active,
           (SELECT COUNT(*)::int FROM public.account_invitations WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() ${companyId ? 'AND account_id = $1' : ''}) AS pending_invitations`,
        empParams
      );

      const waRes = await client.query<{
        connected: number;
        disconnected: number;
        failed: number;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE status = 'connected')::int AS connected,
           COUNT(*) FILTER (WHERE status <> 'connected')::int AS disconnected,
           COUNT(*) FILTER (WHERE connection_state = 'error' OR status = 'error')::int AS failed
         FROM public.whatsapp_config
         ${companyId ? 'WHERE account_id = $1' : ''}`,
        empParams
      );

      const msgRes = await client.query<{
        incoming: number;
        outgoing: number;
        delivery_failed: number;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE m.sender_type = 'customer')::int AS incoming,
           COUNT(*) FILTER (WHERE m.sender_type IN ('agent', 'ai', 'system'))::int AS outgoing,
           COUNT(*) FILTER (WHERE m.status = 'failed')::int AS delivery_failed
         FROM public.messages m
         JOIN public.conversations c ON c.id = m.conversation_id
         WHERE m.created_at >= $1::timestamptz AND m.created_at < $2::timestamptz
           ${companyId ? 'AND c.account_id = $3' : ''}`,
        acctParams
      );

      const whRes = await client.query<{ total: number; failed: number }>(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE status = 'failed' OR error_message IS NOT NULL)::int AS failed
         FROM public.whatsapp_webhook_logs
         WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz
           ${companyId ? 'AND account_id = $3' : ''}`,
        acctParams
      );

      const aiRes = await client.query<{
        provider: string;
        model: string;
        requests: number;
        errors: number;
        input_tokens: string;
        output_tokens: string;
      }>(
        `SELECT
           COALESCE(provider, 'openai') AS provider,
           COALESCE(model, 'unknown') AS model,
           COUNT(*) FILTER (WHERE reply_status = 'sent')::int AS requests,
           COUNT(*) FILTER (WHERE reply_status = 'failed')::int AS errors,
           COALESCE(SUM(prompt_tokens) FILTER (WHERE reply_status = 'sent'), 0)::text AS input_tokens,
           COALESCE(SUM(completion_tokens) FILTER (WHERE reply_status = 'sent'), 0)::text AS output_tokens
         FROM public.ai_reply_logs
         WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz
           ${companyId ? 'AND account_id = $3' : ''}
         GROUP BY COALESCE(provider, 'openai'), COALESCE(model, 'unknown')`,
        acctParams
      );

      const intRes = await client.query<{
        active_crm: number;
        mcp_connections: number;
        api_keys: number;
        api_requests: string;
        crm_operations: string;
        failed_syncs: number;
        active_agents: number;
      }>(
        `SELECT
           (SELECT COUNT(*)::int FROM public.integrations WHERE is_enabled = true ${companyId ? 'AND account_id = $1' : ''}) AS active_crm,
           (SELECT COUNT(*)::int FROM public.integrations WHERE connection_method IN ('mcp', 'mcp_server') ${companyId ? 'AND account_id = $1' : ''}) AS mcp_connections,
           (SELECT COUNT(*)::int FROM public.api_keys WHERE revoked_at IS NULL ${companyId ? 'AND account_id = $1' : ''}) AS api_keys,
           (SELECT COALESCE(SUM(api_requests_used), 0)::text FROM public.company_usage_periods ${companyId ? 'WHERE account_id = $1' : ''}) AS api_requests,
           (SELECT COALESCE(SUM(crm_operations_used), 0)::text FROM public.company_usage_periods ${companyId ? 'WHERE account_id = $1' : ''}) AS crm_operations,
           (SELECT COUNT(*)::int FROM public.integration_sync_logs WHERE status = 'failed' ${companyId ? 'AND account_id = $1' : ''}) AS failed_syncs,
           (SELECT COUNT(*)::int FROM public.ai_agents WHERE is_active = true ${companyId ? 'AND account_id = $1' : ''}) AS active_agents`,
        empParams
      );

      const queueRes = await client.query<{
        pending_automations: number;
        failed_sync_queue: number;
        pending_ai_queue: number;
      }>(
        `SELECT
           (SELECT COUNT(*)::int FROM public.automation_pending_executions WHERE status = 'pending') AS pending_automations,
           (SELECT COUNT(*)::int FROM public.integration_sync_queue WHERE status = 'failed') AS failed_sync_queue,
           (SELECT COUNT(*)::int FROM public.ai_request_queue WHERE status = 'pending') AS pending_ai_queue`
      );

      const companiesRes = await client.query<{
        id: string;
        name: string;
        status: string;
        access_type: string;
        employees: number;
        whatsapp_connected: number;
        ai_requests_used: number;
        api_requests_used: number;
      }>(
        `SELECT a.id, a.name, a.status, a.access_type,
                (SELECT COUNT(*)::int FROM public.workspace_employees e WHERE e.account_id = a.id AND e.is_active = true) AS employees,
                (SELECT COUNT(*)::int FROM public.whatsapp_config w WHERE w.account_id = a.id AND w.status = 'connected') AS whatsapp_connected,
                COALESCE((SELECT SUM(p.ai_requests_used)::int FROM public.company_usage_periods p WHERE p.account_id = a.id), 0) AS ai_requests_used,
                COALESCE((SELECT SUM(p.api_requests_used)::int FROM public.company_usage_periods p WHERE p.account_id = a.id), 0) AS api_requests_used
         FROM public.accounts a
         WHERE a.archived_at IS NULL
         ORDER BY a.created_at DESC
         LIMIT 50`
      );

      return {
        acct: acctRes.rows[0],
        users: userRes.rows[0],
        wa: waRes.rows[0],
        msgs: msgRes.rows[0],
        wh: whRes.rows[0],
        aiRows: aiRes.rows,
        integrations: intRes.rows[0],
        queues: queueRes.rows[0],
        companies: companiesRes.rows,
      };
    }),
  ]);

  let totalAiRequests = 0;
  let totalAiErrors = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let estimatedCostUsd = 0;

  for (const row of data.aiRows) {
    const inTok = Number(row.input_tokens ?? 0);
    const outTok = Number(row.output_tokens ?? 0);
    totalAiRequests += row.requests;
    totalAiErrors += row.errors;
    totalInputTokens += inTok;
    totalOutputTokens += outTok;

    const match = pricingRows.find(
      (p) => p.provider === row.provider.toLowerCase() && p.model === row.model
    );
    const inRate = match?.input_price_per_1m ?? DEFAULT_FALLBACK_PRICING.inputPricePer1m;
    const outRate = match?.output_price_per_1m ?? DEFAULT_FALLBACK_PRICING.outputPricePer1m;
    estimatedCostUsd += (inTok / 1_000_000) * inRate + (outTok / 1_000_000) * outRate;
  }

  return {
    range,
    metrics: {
      totalCompanies: data.acct?.total_companies ?? 0,
      activeCompanies: data.acct?.active_companies ?? 0,
      trialCompanies: data.acct?.trial_companies ?? 0,
      expiredTrials: data.acct?.expired_trials ?? 0,
      suspendedCompanies: data.acct?.suspended_companies ?? 0,
      cancelledCompanies: data.acct?.cancelled_companies ?? 0,
      newCompaniesInPeriod: data.acct?.new_in_period ?? 0,
      totalUsers: data.users?.total_users ?? 0,
      activeEmployees: data.users?.active_employees ?? 0,
      owners: data.users?.owners ?? 0,
      admins: data.users?.admins ?? 0,
      managers: data.users?.managers ?? 0,
      employees: data.users?.employees ?? 0,
      recentlyActiveUsers24h: data.users?.recently_active ?? 0,
      pendingInvitations: data.users?.pending_invitations ?? 0,
      connectedWhatsappAccounts: data.wa?.connected ?? 0,
      disconnectedWhatsappAccounts: data.wa?.disconnected ?? 0,
      failedWhatsappAccounts: data.wa?.failed ?? 0,
      webhookEvents: data.wh?.total ?? 0,
      webhookDeliveryFailures: data.wh?.failed ?? 0,
      incomingMessages: data.msgs?.incoming ?? 0,
      outgoingMessages: data.msgs?.outgoing ?? 0,
      messageDeliveryFailures: data.msgs?.delivery_failed ?? 0,
      aiRequests: totalAiRequests,
      aiInputTokens: totalInputTokens,
      aiOutputTokens: totalOutputTokens,
      aiTotalTokens: totalInputTokens + totalOutputTokens,
      aiProviderErrors: totalAiErrors,
      activeAiAgents: data.integrations?.active_agents ?? 0,
      estimatedAiCost: {
        amount: Number(estimatedCostUsd.toFixed(6)),
        currency: 'USD',
        isEstimate: true,
        disclaimer: 'Estimated from configured provider pricing metadata; not billed invoice.',
      },
      activeCrmIntegrations: data.integrations?.active_crm ?? 0,
      mcpConnections: data.integrations?.mcp_connections ?? 0,
      apiKeys: data.integrations?.api_keys ?? 0,
      apiRequests: Number(data.integrations?.api_requests ?? 0),
      crmOperations: Number(data.integrations?.crm_operations ?? 0),
      failedIntegrationSyncs: data.integrations?.failed_syncs ?? 0,
    },
    platformHealth: {
      status: health.ok ? 'healthy' : 'degraded',
      dbOk: health.ok,
      dbLatencyMs: health.latencyMs,
      queueBacklog:
        (data.queues?.pending_automations ?? 0) + (data.queues?.pending_ai_queue ?? 0),
      failedJobs: data.queues?.failed_sync_queue ?? 0,
    },
    companies: data.companies,
  };
}

export async function getSystemHealthSnapshot(forceRefresh = false): Promise<SystemHealthSnapshot> {
  if (!forceRefresh && healthCache && healthCache.expiresAt > Date.now()) {
    return healthCache.payload;
  }

  const [db, stats] = await Promise.all([
    checkDbHealth(),
    withPlatformAdminContext(async (client) => {
      const res = await client.query<{
        wh_total: number;
        wh_failed: number;
        ai_sent: number;
        ai_failed: number;
        auto_pending: number;
        auto_failed: number;
        ai_queued: number;
        sync_pending: number;
        sync_failed: number;
        storage_files: number;
        storage_bytes: string;
      }>(
        `SELECT
           (SELECT COUNT(*)::int FROM public.whatsapp_webhook_logs WHERE created_at >= now() - interval '24 hours') AS wh_total,
           (SELECT COUNT(*)::int FROM public.whatsapp_webhook_logs WHERE created_at >= now() - interval '24 hours' AND (status = 'failed' OR error_message IS NOT NULL)) AS wh_failed,
           (SELECT COUNT(*)::int FROM public.ai_reply_logs WHERE created_at >= now() - interval '24 hours' AND reply_status = 'sent') AS ai_sent,
           (SELECT COUNT(*)::int FROM public.ai_reply_logs WHERE created_at >= now() - interval '24 hours' AND reply_status = 'failed') AS ai_failed,
           (SELECT COUNT(*)::int FROM public.automation_pending_executions WHERE status = 'pending') AS auto_pending,
           (SELECT COUNT(*)::int FROM public.automation_pending_executions WHERE status = 'failed') AS auto_failed,
           (SELECT COUNT(*)::int FROM public.ai_request_queue WHERE status = 'pending') AS ai_queued,
           (SELECT COUNT(*)::int FROM public.integration_sync_queue WHERE status = 'pending') AS sync_pending,
           (SELECT COUNT(*)::int FROM public.integration_sync_queue WHERE status = 'failed') AS sync_failed,
           (SELECT COUNT(*)::int FROM public.stored_files) AS storage_files,
           (SELECT COALESCE(SUM(size_bytes), 0)::text FROM public.stored_files) AS storage_bytes`
      );

      const alertsRes = await client.query<{
        id: string;
        scope_key: string;
        account_id: string | null;
        alert_key: string;
        severity: string;
        title: string;
        dispatched_at: string;
      }>(
        `SELECT id, scope_key, account_id::text, alert_key, severity, title, dispatched_at::text
         FROM public.usage_alert_dispatches
         ORDER BY dispatched_at DESC
         LIMIT 25`
      );

      return { row: res.rows[0], alerts: alertsRes.rows };
    }),
  ]);

  const r = stats.row;
  const payload: SystemHealthSnapshot = {
    status: db.ok && (r?.sync_failed ?? 0) < 50 ? 'healthy' : 'degraded',
    checkedAt: new Date().toISOString(),
    db: { ok: db.ok, latencyMs: db.latencyMs },
    webhooks24h: { total: r?.wh_total ?? 0, failed: r?.wh_failed ?? 0 },
    ai24h: { sent: r?.ai_sent ?? 0, failed: r?.ai_failed ?? 0 },
    queues: {
      automationPending: r?.auto_pending ?? 0,
      automationFailed: r?.auto_failed ?? 0,
      aiQueued: r?.ai_queued ?? 0,
      integrationSyncPending: r?.sync_pending ?? 0,
      integrationSyncFailed: r?.sync_failed ?? 0,
    },
    storage: {
      totalFiles: r?.storage_files ?? 0,
      totalMb: Math.ceil(Number(r?.storage_bytes ?? 0) / (1024 * 1024)),
    },
    recentAlerts: stats.alerts,
  };

  healthCache = { expiresAt: Date.now() + 15_000, payload };
  return payload;
}

export async function evaluateAndDispatchUsageAlerts(now: Date = new Date()) {
  const thresholds = [100, 90, 75, 50];
  let dispatched = 0;

  const accounts = await withPlatformAdminContext(async (client) => {
    const res = await client.query<{
      id: string;
      name: string;
      owner_user_id: string | null;
      status: string;
    }>(
      `SELECT id, name, owner_user_id::text, status
       FROM public.accounts
       WHERE archived_at IS NULL AND status IN ('active', 'trial')`
    );
    return res.rows;
  });

  const periodKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

  for (const acct of accounts) {
    const [terms, usage, period] = await Promise.all([
      resolveCompanyPlanTerms(acct.id),
      getResourceUsageSnapshot(acct.id),
      getOrCreateBillingPeriod(acct.id, now),
    ]);

    const checks: Array<{ key: string; used: number; limit: number | null }> = [
      { key: 'employees', used: usage.employees, limit: terms.effectiveLimits.employees.limit },
      { key: 'whatsapp_accounts', used: usage.whatsapp_accounts, limit: terms.effectiveLimits.whatsapp_accounts.limit },
      { key: 'ai_agents', used: usage.ai_agents, limit: terms.effectiveLimits.ai_agents.limit },
      { key: 'ai_requests', used: period.ai_requests_used, limit: terms.effectiveLimits.ai_requests.limit },
      { key: 'storage_mb', used: usage.storage_mb, limit: terms.effectiveLimits.storage_mb.limit },
    ];

    for (const c of checks) {
      if (!c.limit || c.limit <= 0) continue;
      const pct = Math.floor((c.used / c.limit) * 100);
      const matched = thresholds.find((t) => pct >= t);
      if (!matched) continue;

      const alertKey = `quota:${c.key}:${matched}:${periodKey}`;
      const severity = matched >= 90 ? 'critical' : 'warning';
      const title = `${acct.name}: ${c.key.replace(/_/g, ' ')} reached ${matched}% (${c.used}/${c.limit})`;

      const inserted = await withPlatformAdminContext(async (client) => {
        const ins = await client.query<{ id: string }>(
          `INSERT INTO public.usage_alert_dispatches (
             scope_key, account_id, alert_key, threshold_pct, severity, title, details
           ) VALUES ('company', $1, $2, $3, $4, $5, $6::jsonb)
           ON CONFLICT (scope_key, account_id, alert_key) DO NOTHING
           RETURNING id`,
          [
            acct.id,
            alertKey,
            matched,
            severity,
            title,
            JSON.stringify({ resource: c.key, used: c.used, limit: c.limit, pct }),
          ]
        );
        if (ins.rows.length === 0) return false;

        if (acct.owner_user_id) {
          await client.query(`SELECT set_config('app.account_id', $1, true)`, [acct.id]);
          await client.query(
            `INSERT INTO public.notifications (account_id, user_id, type, title, body)
             VALUES ($1, $2, 'quota_alert', $3, $4)`,
            [
              acct.id,
              acct.owner_user_id,
              title,
              `Usage is at ${pct}% of your plan quota. Review usage in Settings → Subscription.`,
            ]
          ).catch(() => {});
        }
        return true;
      });

      if (inserted) dispatched += 1;
    }
  }

  return { checkedCompanies: accounts.length, dispatchedAlerts: dispatched };
}

export async function generateMonitoringCsvExport(params: {
  reportType: MonitoringReportType;
  range: ResolvedDateRange;
  companyId?: string | null;
  admin: PlatformAdminContext;
  ipAddress?: string | null;
}): Promise<{ filename: string; csv: string }> {
  const { reportType, range, companyId } = params;
  const rows: string[][] = [];

  await withPlatformAdminContext(async (client) => {
    if (reportType === 'company_usage' || reportType === 'subscription_usage') {
      rows.push(['Company ID', 'Company Name', 'Status', 'Access Type', 'AI Requests Used', 'AI Input Tokens', 'AI Output Tokens', 'API Requests', 'CRM Operations', 'Broadcast Recipients']);
      const res = await client.query<{
        id: string;
        name: string;
        status: string;
        access_type: string;
        ai_req: string;
        ai_in: string;
        ai_out: string;
        api_req: string;
        crm_ops: string;
        bc_rec: string;
      }>(
        `SELECT a.id, a.name, a.status, a.access_type,
                COALESCE(SUM(p.ai_requests_used), 0)::text AS ai_req,
                COALESCE(SUM(p.ai_input_tokens_used), 0)::text AS ai_in,
                COALESCE(SUM(p.ai_output_tokens_used), 0)::text AS ai_out,
                COALESCE(SUM(p.api_requests_used), 0)::text AS api_req,
                COALESCE(SUM(p.crm_operations_used), 0)::text AS crm_ops,
                COALESCE(SUM(p.broadcast_recipients_used), 0)::text AS bc_rec
         FROM public.accounts a
         LEFT JOIN public.company_usage_periods p ON p.account_id = a.id
         ${companyId ? 'WHERE a.id = $1' : ''}
         GROUP BY a.id, a.name, a.status, a.access_type
         ORDER BY a.name ASC`,
        companyId ? [companyId] : []
      );
      for (const r of res.rows) {
        rows.push([r.id, r.name, r.status, r.access_type, r.ai_req, r.ai_in, r.ai_out, r.api_req, r.crm_ops, r.bc_rec]);
      }
    } else if (reportType === 'ai_usage') {
      rows.push(['Account ID', 'Provider', 'Model', 'Status', 'Prompt Tokens', 'Completion Tokens', 'Created At']);
      const res = await client.query<{
        account_id: string;
        provider: string;
        model: string;
        reply_status: string;
        prompt_tokens: number | null;
        completion_tokens: number | null;
        created_at: string;
      }>(
        `SELECT account_id::text, COALESCE(provider, ''), COALESCE(model, ''), reply_status,
                prompt_tokens, completion_tokens, created_at::text
         FROM public.ai_reply_logs
         WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz
           ${companyId ? 'AND account_id = $3' : ''}
         ORDER BY created_at DESC LIMIT 2000`,
        companyId ? [range.startIso, range.endIso, companyId] : [range.startIso, range.endIso]
      );
      for (const r of res.rows) {
        rows.push([r.account_id, r.provider, r.model, r.reply_status, String(r.prompt_tokens ?? 0), String(r.completion_tokens ?? 0), r.created_at]);
      }
    } else if (reportType === 'integration_failures') {
      rows.push(['Account ID', 'Integration ID', 'Direction', 'Entity Type', 'HTTP Status', 'Error', 'Created At']);
      const res = await client.query<{
        account_id: string;
        integration_id: string;
        direction: string;
        entity_type: string;
        http_status: number | null;
        error_message: string | null;
        created_at: string;
      }>(
        `SELECT account_id::text, integration_id::text, direction, entity_type, http_status,
                COALESCE(error_message, error, '') AS error_message, created_at::text
         FROM public.integration_sync_logs
         WHERE status = 'failed' AND created_at >= $1::timestamptz AND created_at < $2::timestamptz
           ${companyId ? 'AND account_id = $3' : ''}
         ORDER BY created_at DESC LIMIT 1000`,
        companyId ? [range.startIso, range.endIso, companyId] : [range.startIso, range.endIso]
      );
      for (const r of res.rows) {
        rows.push([r.account_id, r.integration_id, r.direction, r.entity_type, String(r.http_status ?? ''), r.error_message ?? '', r.created_at]);
      }
    } else {
      rows.push(['Action', 'Admin Email', 'Target Type', 'Target ID', 'Created At']);
      const res = await client.query<{
        action: string;
        admin_email: string | null;
        target_type: string | null;
        target_id: string | null;
        created_at: string;
      }>(
        `SELECT action, admin_email, target_type, target_id, created_at::text
         FROM public.platform_audit_logs
         WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz
         ORDER BY created_at DESC LIMIT 1000`,
        [range.startIso, range.endIso]
      );
      for (const r of res.rows) {
        rows.push([r.action, r.admin_email ?? '', r.target_type ?? '', r.target_id ?? '', r.created_at]);
      }
    }

    await recordPlatformAuditLog({
      adminId: params.admin.adminId,
      adminEmail: params.admin.email,
      action: 'admin.monitoring_csv_exported',
      targetType: companyId ? 'account' : 'platform',
      targetId: companyId ?? null,
      ipAddress: params.ipAddress ?? null,
      details: { reportType, range },
      client,
    });
  });

  const csv = rows.map((line) => line.map(sanitizeCsvCell).join(',')).join('\n');
  return {
    filename: `businzcalls-${reportType}-${range.preset}.csv`,
    csv,
  };
}
