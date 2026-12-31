import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { query } from '@/lib/db/pool';
import { runServiceQuery, runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { decrypt } from '@/lib/whatsapp/encryption';
import { buildAuthHeaders } from '@/lib/integrations/auth-headers';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import {
  formatIstDateTimeLabel,
  generateMdDispatchPdfBuffer,
  SAMPLE_MD_DISPATCH_DATA,
  type MdDispatchReportData,
} from './md-dispatch-pdf';
import type { InwardReportData } from './md-inward-pdf';
import type { PettyCashReportData } from './md-petty-cash-pdf';

export type MdDispatchDeliveryMode = 'document' | 'template';

export interface MdDispatchReportSettings {
  accountId: string;
  enabled: boolean;
  sendTimeIst: string; // "HH:MM" in 24h IST
  recipientPhones: string[];
  fromWhatsappConfigId: string | null;
  crmEndpointPath: string;
  deliveryMode: MdDispatchDeliveryMode;
  lastSentDateIst: string | null;
  lastSentAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
}

const DEFAULT_CRM_ENDPOINT = '/api/external/v1/dispatch/daily-report';

export function getIstDateAndTime(date = new Date()): { dateIst: string; timeIst: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return {
    dateIst: `${get('year')}-${get('month')}-${get('day')}`,
    timeIst: `${get('hour')}:${get('minute')}`,
  };
}

let schemaEnsured = false;

export async function ensureMdDispatchSchema(): Promise<void> {
  if (schemaEnsured) return;
  try {
    const check = await runServiceQuery<{ tbl: string | null }>(
      'worker',
      `SELECT to_regclass('public.md_dispatch_report_settings')::text AS tbl`
    );
    if (check.rows[0]?.tbl) {
      await runServiceQuery(
        'worker',
        `ALTER TABLE public.md_dispatch_report_settings
         ADD COLUMN IF NOT EXISTS delivery_mode TEXT NOT NULL DEFAULT 'document'`
      ).catch(() => {});
      schemaEnsured = true;
      return;
    }
  } catch {
    // Fall through to CREATE TABLE attempt
  }
  await runServiceQuery(
    'worker',
    `CREATE TABLE IF NOT EXISTS public.md_dispatch_report_settings (
       account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
       enabled BOOLEAN NOT NULL DEFAULT false,
       send_time_ist TEXT NOT NULL DEFAULT '18:30',
       recipient_phones TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
       from_whatsapp_config_id UUID,
       crm_endpoint_path TEXT NOT NULL DEFAULT '${DEFAULT_CRM_ENDPOINT}',
       delivery_mode TEXT NOT NULL DEFAULT 'document',
       last_sent_date_ist TEXT,
       last_sent_at TIMESTAMPTZ,
       last_status TEXT,
       last_error TEXT,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     );
     CREATE TABLE IF NOT EXISTS public.md_dispatch_report_artifacts (
       token TEXT PRIMARY KEY,
       account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
       filename TEXT NOT NULL,
       pdf_bytes BYTEA NOT NULL,
       expires_at TIMESTAMPTZ NOT NULL,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     );`
  );
  schemaEnsured = true;
}

export async function getMdDispatchSettings(
  accountId: string
): Promise<MdDispatchReportSettings> {
  await ensureMdDispatchSchema();
  const { rows } = await query<{
    account_id: string;
    enabled: boolean;
    send_time_ist: string;
    recipient_phones: string[] | null;
    from_whatsapp_config_id: string | null;
    crm_endpoint_path: string;
    delivery_mode: string | null;
    last_sent_date_ist: string | null;
    last_sent_at: string | null;
    last_status: string | null;
    last_error: string | null;
  }>(
    `SELECT account_id, enabled, send_time_ist, recipient_phones,
            from_whatsapp_config_id, crm_endpoint_path, delivery_mode,
            last_sent_date_ist, last_sent_at::text, last_status, last_error
     FROM public.md_dispatch_report_settings
     WHERE account_id = $1
     LIMIT 1`,
    [accountId]
  );

  const row = rows[0];
  if (!row) {
    return {
      accountId,
      enabled: false,
      sendTimeIst: '18:30',
      recipientPhones: [],
      fromWhatsappConfigId: null,
      crmEndpointPath: DEFAULT_CRM_ENDPOINT,
      deliveryMode: 'document',
      lastSentDateIst: null,
      lastSentAt: null,
      lastStatus: null,
      lastError: null,
    };
  }
  let lastStatus = row.last_status;
  let lastError = row.last_error;

  // Reconcile with real Meta webhook delivery statuses so Reports never shows
  // "SENT" when WhatsApp later rejected a recipient (e.g. error 131047).
  if (row.last_sent_at) {
    try {
      const msgRes = await runServiceQuery<{
        status: string;
        error_code: string | null;
        error_title: string | null;
      }>(
        'worker',
        `SELECT status, error_code::text, error_title
         FROM public.messages
         WHERE account_id = $1
           AND content_type IN ('document', 'template')
           AND media_url LIKE '%/api/reports/md-dispatch/public/%'
           AND created_at >= ($2::timestamptz - interval '2 minutes')
         ORDER BY created_at DESC
         LIMIT 20`,
        [accountId, row.last_sent_at]
      );
      if (msgRes.rows.length > 0) {
        const failed = msgRes.rows.filter((m) => m.status === 'failed');
        const delivered = msgRes.rows.filter(
          (m) => m.status === 'delivered' || m.status === 'read'
        );
        if (failed.length > 0) {
          lastStatus = delivered.length > 0 ? 'partial' : 'failed';
          const sampleErr = failed[0].error_code
            ? `${failed[0].error_code}${failed[0].error_title ? ` (${failed[0].error_title})` : ''}`
            : failed[0].error_title || 'Delivery failed';
          lastError = `${delivered.length} delivered, ${failed.length} failed — ${sampleErr}`;
        } else if (delivered.length > 0) {
          lastStatus = 'delivered';
          lastError = null;
        }
      }
    } catch {
      // Keep stored status if message reconciliation query is unavailable
    }
  }

  return {
    accountId: row.account_id,
    enabled: row.enabled,
    sendTimeIst: row.send_time_ist,
    recipientPhones: row.recipient_phones ?? [],
    fromWhatsappConfigId: row.from_whatsapp_config_id,
    crmEndpointPath: row.crm_endpoint_path || DEFAULT_CRM_ENDPOINT,
    deliveryMode: row.delivery_mode === 'template' ? 'template' : 'document',
    lastSentDateIst: row.last_sent_date_ist,
    lastSentAt: row.last_sent_at,
    lastStatus,
    lastError,
  };
}

export async function upsertMdDispatchSettings(
  accountId: string,
  input: {
    enabled: boolean;
    sendTimeIst: string;
    recipientPhones: string[];
    fromWhatsappConfigId: string | null;
    crmEndpointPath?: string;
    deliveryMode?: MdDispatchDeliveryMode;
  }
): Promise<MdDispatchReportSettings> {
  await ensureMdDispatchSchema();
  const timeMatch = /^([01]\d|2[0-3]):([0-5]\d)$/.test(input.sendTimeIst)
    ? input.sendTimeIst
    : '18:30';
  const phones = input.recipientPhones
    .map((p) => p.trim())
    .filter(Boolean);
  const endpoint = (input.crmEndpointPath || DEFAULT_CRM_ENDPOINT).trim() || DEFAULT_CRM_ENDPOINT;
  const deliveryMode: MdDispatchDeliveryMode =
    input.deliveryMode === 'template' ? 'template' : 'document';

  await query(
    `INSERT INTO public.md_dispatch_report_settings (
       account_id, enabled, send_time_ist, recipient_phones,
       from_whatsapp_config_id, crm_endpoint_path, delivery_mode, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (account_id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       send_time_ist = EXCLUDED.send_time_ist,
       recipient_phones = EXCLUDED.recipient_phones,
       from_whatsapp_config_id = EXCLUDED.from_whatsapp_config_id,
       crm_endpoint_path = EXCLUDED.crm_endpoint_path,
       delivery_mode = EXCLUDED.delivery_mode,
       last_sent_date_ist = CASE
         WHEN public.md_dispatch_report_settings.send_time_ist IS DISTINCT FROM EXCLUDED.send_time_ist
           OR (public.md_dispatch_report_settings.enabled = false AND EXCLUDED.enabled = true)
         THEN NULL
         ELSE public.md_dispatch_report_settings.last_sent_date_ist
       END,
       updated_at = now()`,
    [accountId, input.enabled, timeMatch, phones, input.fromWhatsappConfigId, endpoint, deliveryMode]
  );

  return getMdDispatchSettings(accountId);
}

export function resolveReportDateIst(sendTimeIst?: string, now = new Date()): {
  reportDateIst: string;
  displayReportDate: string;
  isPreviousDay: boolean;
} {
  const { dateIst, timeIst } = getIstDateAndTime(now);
  const checkTime = sendTimeIst || timeIst;
  const hour = Number(checkTime.split(':')[0] ?? 12);
  // Morning schedules (before 12:00 PM IST) automatically report the previous day's closed data.
  const isPreviousDay = Number.isFinite(hour) && hour < 12;
  const d = new Date(`${dateIst}T12:00:00Z`);
  if (isPreviousDay) {
    d.setUTCDate(d.getUTCDate() - 1);
  }
  const reportDateIst = d.toISOString().slice(0, 10);
  const displayReportDate = new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(d);
  return { reportDateIst, displayReportDate, isPreviousDay };
}

const EMPTY_CARD = (label: string, accentColor = '#0D2B56') => ({
  label,
  value: '0',
  sublabel: '',
  accentColor,
});

function normalizeLiveDispatchPayload(raw: Record<string, unknown>): MdDispatchReportData {
  // Already in exact MdDispatchReportData shape?
  const ensure4 = (
    arr: unknown,
    fallback: [
      MdDispatchReportData['todayCards'][0],
      MdDispatchReportData['todayCards'][1],
      MdDispatchReportData['todayCards'][2],
      MdDispatchReportData['todayCards'][3],
    ]
  ): [
    MdDispatchReportData['todayCards'][0],
    MdDispatchReportData['todayCards'][1],
    MdDispatchReportData['todayCards'][2],
    MdDispatchReportData['todayCards'][3],
  ] => {
    const src = Array.isArray(arr) ? arr : [];
    const pick = (i: number) => {
      const item = src[i] as Record<string, unknown> | undefined;
      if (!item || typeof item !== 'object') return fallback[i];
      return {
        label: String(item.label ?? fallback[i].label),
        value: String(item.value ?? fallback[i].value),
        sublabel: String(item.sublabel ?? fallback[i].sublabel),
        accentColor: String(item.accentColor ?? fallback[i].accentColor),
        valueColor: item.valueColor ? String(item.valueColor) : fallback[i].valueColor,
      };
    };
    return [pick(0), pick(1), pick(2), pick(3)];
  };

  const dp = (raw.dispatchPerformance ?? {}) as Record<string, unknown>;
  const om = (raw.overdueMovement ?? {}) as Record<string, unknown>;
  const vr = (raw.valueAtRisk ?? {}) as Record<string, unknown>;
  const pa = (raw.planAchievement ?? {}) as Record<string, unknown>;
  const ag = (raw.ageing ?? {}) as Record<string, Record<string, unknown>>;

  const todayCreated = Number(dp.todayCreated ?? 0);
  const todayDispatched = Number(dp.todayDispatched ?? 0);
  const todayPending = Number(dp.todayPending ?? 0);
  const todayFuture = Number(dp.todayFuture ?? 0);

  const rawTodayBoms = Array.isArray(raw.todayBoms) ? raw.todayBoms : [];
  const todayBoms = rawTodayBoms.map((b: Record<string, unknown>) => {
    const statusStr = String(b.status ?? '').toUpperCase();
    const tone: 'green' | 'amber' | 'blue' =
      b.tone === 'green' || b.tone === 'amber' || b.tone === 'blue'
        ? b.tone
        : statusStr.includes('DISPATCH')
          ? 'green'
          : statusStr.includes('SCHEDULED') || statusStr.includes('FUTURE')
            ? 'blue'
            : 'amber';
    return {
      bomNumber: String(b.bomNumber ?? b.bom ?? '-'),
      customerName: String(b.customerName ?? b.customer ?? 'Unknown'),
      promisedDispatch: String(b.promisedDispatch ?? b.promise ?? '-'),
      statusReason: String(b.statusReason ?? b.reason ?? b.status ?? '-'),
      tone,
    };
  });

  const rawExceptions = Array.isArray(raw.exceptions) ? raw.exceptions : [];
  const exceptions = rawExceptions.map((e: Record<string, unknown>) => ({
    bom: String(e.bom ?? '-'),
    customer: String(e.customer ?? 'Unknown'),
    placed: String(e.placed ?? '-'),
    promise: String(e.promise ?? '-'),
    days: Number(e.days ?? 0) || 0,
    rsL: String(e.rsL ?? '0.00'),
    statusReason: String(e.statusReason ?? '-'),
    owner: String(e.owner ?? 'Unassigned'),
    revised: String(e.revised ?? '-'),
    fails: Number(e.fails ?? 0) || 0,
    md: Boolean(e.md),
  }));

  const rawDepts = Array.isArray(raw.departmentRows ?? raw.departments)
    ? ((raw.departmentRows ?? raw.departments) as Record<string, unknown>[])
    : [];
  const criticalByDept = new Map<string, number>();
  for (const e of rawExceptions) {
    const deptName = String(e.dept ?? e.department ?? 'Other').trim();
    const daysNum = Number(e.days ?? 0) || 0;
    if (daysNum >= 7) {
      criticalByDept.set(deptName, (criticalByDept.get(deptName) ?? 0) + 1);
    }
  }
  const departmentRows = rawDepts.map((d) => {
    const department = String(d.department ?? d.dept ?? 'Other');
    const open = Number(d.open ?? 0) || 0;
    const derivedCritical = criticalByDept.get(department);
    const critical =
      d.critical !== undefined
        ? Number(d.critical) || 0
        : derivedCritical !== undefined
          ? derivedCritical
          : 0;
    return {
      department,
      open,
      critical,
      valueL: String(d.valueL ?? d.rsL ?? '0.00'),
    };
  });

  const totalOpen = Number(om.totalOpen ?? exceptions.length);
  const critical7Plus = Number(om.critical7Plus ?? exceptions.filter((e) => e.days >= 7).length);
  const totalValueL = String(
    vr.rsL ?? exceptions.reduce((s, e) => s + (Number(e.rsL) || 0), 0).toFixed(2)
  );
  const criticalRsL = String(vr.criticalRsL ?? '0.00');

  const rawAgeingRows = Array.isArray(raw.ageingRows) ? raw.ageingRows : null;
  const ageingRows = rawAgeingRows
    ? (rawAgeingRows as MdDispatchReportData['ageingRows'])
    : [
        {
          bucket: '0 days (Today)',
          countLabel: `${Number(ag.d0?.count ?? 0)} BOMs`,
          valueLabel: `Rs. ${String(ag.d0?.rsL ?? '0.00')} L`,
          pct: totalOpen > 0 ? Math.round((Number(ag.d0?.count ?? 0) / totalOpen) * 100) : 0,
          barColor: '#2563EB',
          valueColor: '#0D2B56',
        },
        {
          bucket: '1-3 days',
          countLabel: `${Number(ag.d1_3?.count ?? 0)} BOMs`,
          valueLabel: `Rs. ${String(ag.d1_3?.rsL ?? '0.00')} L`,
          pct: totalOpen > 0 ? Math.round((Number(ag.d1_3?.count ?? 0) / totalOpen) * 100) : 0,
          barColor: '#D97706',
          valueColor: '#B45309',
        },
        {
          bucket: '4-6 days',
          countLabel: `${Number(ag.d4_6?.count ?? 0)} BOMs`,
          valueLabel: `Rs. ${String(ag.d4_6?.rsL ?? '0.00')} L`,
          pct: totalOpen > 0 ? Math.round((Number(ag.d4_6?.count ?? 0) / totalOpen) * 100) : 0,
          barColor: '#EA580C',
          valueColor: '#C2410C',
        },
        {
          bucket: '7+ days (Critical)',
          countLabel: `${Number(ag.d7Plus?.count ?? 0)} BOMs`,
          valueLabel: `Rs. ${String(ag.d7Plus?.rsL ?? '0.00')} L`,
          pct: totalOpen > 0 ? Math.round((Number(ag.d7Plus?.count ?? 0) / totalOpen) * 100) : 0,
          barColor: '#DC2626',
          valueColor: '#B91C1C',
        },
      ];

  const rawDecisions = Array.isArray(raw.decisions ?? raw.mdDecisions)
    ? ((raw.decisions ?? raw.mdDecisions) as Record<string, unknown>[])
    : [];
  const decisions = rawDecisions.slice(0, 6).map((d) => {
    const rawVal = String(d.valueL ?? d.rsL ?? '0.00').trim();
    const formattedVal = /rs/i.test(rawVal) ? rawVal : `Rs. ${rawVal} L`;
    return {
      bom: String(d.bom ?? '-'),
      customer: String(d.customer ?? 'Unknown'),
      days: d.days !== undefined ? `${String(d.days)}d` : '-',
      valueL: formattedVal,
      action: String(d.action ?? '-'),
      meta: String(d.meta ?? `${String(d.owner ?? 'Unassigned')}`),
    };
  });

  const rawTrend = Array.isArray(raw.trendPoints ?? raw.trend7d)
    ? ((raw.trendPoints ?? raw.trend7d) as Record<string, unknown>[])
    : [];
  const trendPoints = rawTrend.map((tp) => ({
    dateLabel: String(tp.dateLabel ?? tp.date ?? ''),
    pct: Number(tp.pct ?? 0) || 0,
  }));

  return {
    companyTitle: String(raw.companyTitle ?? 'VRMSTRUCTURES'),
    companySubtitle: String(raw.companySubtitle ?? 'INDIA PRIVATE LIMITED'),
    reportTitle: String(raw.reportTitle ?? 'MD Daily Dispatch Control Report'),
    dateTimeLabel: String(raw.dateTimeLabel ?? formatIstDateTimeLabel()),
    isSample: false,
    todaySummaryHeading: String(raw.todaySummaryHeading ?? "Today's BOM Summary"),
    todayCards: ensure4(raw.todayCards, [
      { ...EMPTY_CARD('Created', '#0D2B56'), value: String(todayCreated) },
      { ...EMPTY_CARD('Dispatched', '#15803D'), value: String(todayDispatched) },
      { ...EMPTY_CARD('Pending', '#B45309'), value: String(todayPending) },
      { ...EMPTY_CARD('Future', '#1D4ED8'), value: String(todayFuture) },
    ]),
    perfCards: ensure4(raw.perfCards, [
      {
        label: 'Plan Achievement',
        value: `${String(pa.pct ?? '100.0')}%`,
        sublabel: `Target ${String(pa.target ?? '95.0')}%`,
        accentColor: '#15803D',
      },
      {
        label: 'Cleared Today',
        value: String(dp.clearedToday ?? pa.cleared ?? 0),
        sublabel: `of ${String(dp.dueToday ?? pa.due ?? 0)} due`,
        accentColor: '#0D2B56',
      },
      {
        label: 'Dispatched Today',
        value: String(todayDispatched),
        sublabel: `of ${todayCreated} created`,
        accentColor: '#15803D',
      },
      {
        label: 'Pending Today',
        value: String(todayPending),
        sublabel: `${todayFuture} future`,
        accentColor: '#B45309',
      },
    ]),
    perfFootnote: String(raw.perfFootnote ?? 'Live data from Businz CRM BOM & Dispatch records.'),
    overdueCards: ensure4(raw.overdueCards, [
      { label: 'Prior Overdue', value: String(om.priorOverdue ?? 0), sublabel: '1+ days overdue', accentColor: '#B45309' },
      { label: 'Due Today', value: String(om.missedToday ?? 0), sublabel: '0 days overdue', accentColor: '#0D2B56' },
      { label: 'Total Open', value: String(totalOpen), sublabel: 'Active un-dispatched', accentColor: '#0D2B56' },
      { label: 'Critical (7+d)', value: String(critical7Plus), sublabel: 'MD escalation', accentColor: '#B91C1C', valueColor: '#B91C1C' },
    ]),
    attentionCards: ensure4(raw.attentionCards, [
      { label: 'Value at Risk', value: `Rs. ${totalValueL} L`, sublabel: `${totalOpen} open BOMs`, accentColor: '#0D2B56' },
      { label: 'Critical Value', value: `Rs. ${criticalRsL} L`, sublabel: `${critical7Plus} BOMs (7+d)`, accentColor: '#B91C1C', valueColor: '#B91C1C' },
      { label: 'Departments', value: String(departmentRows.length), sublabel: 'With open BOMs', accentColor: '#D97706' },
      { label: 'MD Decisions', value: String(critical7Plus), sublabel: `Top ${Math.min(2, decisions.length)} shown on p.2`, accentColor: '#B91C1C' },
    ]),
    ageingRows,
    ageingTotalCount: String(raw.ageingTotalCount ?? `${totalOpen} BOMs`),
    ageingTotalValue: String(raw.ageingTotalValue ?? `Rs. ${totalValueL} L`),
    departmentRows,
    departmentTotalOpen: Number(raw.departmentTotalOpen ?? departmentRows.reduce((s, d) => s + d.open, 0)),
    departmentTotalCritical: Number(raw.departmentTotalCritical ?? departmentRows.reduce((s, d) => s + d.critical, 0)),
    departmentTotalValueL: String(
      raw.departmentTotalValueL ??
        departmentRows.reduce((s, d) => s + (Number(d.valueL) || 0), 0).toFixed(2)
    ),
    decisions,
    tomorrowPlanned: Number(raw.tomorrowPlanned ?? todayFuture),
    tomorrowReady: Number(raw.tomorrowReady ?? 0),
    tomorrowAtRisk: Number(raw.tomorrowAtRisk ?? todayPending),
    tomorrowBreakdown: String(raw.tomorrowBreakdown ?? `Open BOMs: ${totalOpen}, Critical (7+d): ${critical7Plus}`),
    tomorrowSummary: String(raw.tomorrowSummary ?? `${todayFuture} future scheduled`),
    tomorrowNote: String(raw.tomorrowNote ?? 'Live Businz CRM snapshot.'),
    targetPct: Number(raw.targetPct ?? pa.target ?? 95),
    trendPoints,
    todayDispatchedCount: Number(raw.todayDispatchedCount ?? todayDispatched),
    todayPendingCount: Number(raw.todayPendingCount ?? todayPending),
    todayFutureCount: Number(raw.todayFutureCount ?? todayFuture),
    exceptionsPriorCount: Number(raw.exceptionsPriorCount ?? om.priorOverdue ?? 0),
    exceptionsMissedTodayCount: Number(raw.exceptionsMissedTodayCount ?? om.missedToday ?? 0),
    todayBoms,
    exceptions,
  };
}

export async function fetchMdDispatchReportData(
  accountId: string,
  crmEndpointPath?: string,
  reportDateIst?: string,
  options?: { allowSample?: boolean }
): Promise<MdDispatchReportData> {
  const endpoint = crmEndpointPath || DEFAULT_CRM_ENDPOINT;
  const allowSample = options?.allowSample ?? false;
  let failureReason = 'No enabled Businz CRM integration with a base URL was found.';

  try {
    const { rows } = await query<{
      name: string;
      base_url: string | null;
      auth_type: string;
      encrypted_credentials: string | null;
    }>(
      `SELECT name, base_url, auth_type, encrypted_credentials
       FROM public.integrations
       WHERE account_id = $1 AND is_enabled = true
       ORDER BY (name = 'Businz_CRM') DESC, created_at ASC
       LIMIT 1`,
      [accountId]
    );
    const integration = rows[0];
    if (integration?.base_url) {
      let creds: Record<string, unknown> = {};
      if (integration.encrypted_credentials) {
        try {
          creds = JSON.parse(decrypt(integration.encrypted_credentials)) as Record<string, unknown>;
        } catch {
          creds = {};
        }
      }
      const headers = buildAuthHeaders(integration.auth_type, creds);
      const baseEndpoint = `${integration.base_url.replace(/\/+$/, '')}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;
      const url = reportDateIst
        ? `${baseEndpoint}${baseEndpoint.includes('?') ? '&' : '?'}reportDate=${encodeURIComponent(reportDateIst)}`
        : baseEndpoint;
      const res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(12000),
      });
      if (res.ok) {
        const json = (await res.json()) as { data?: Partial<MdDispatchReportData> } | Partial<MdDispatchReportData>;
        const payload = 'data' in json && json.data ? json.data : (json as Partial<MdDispatchReportData>);
        if (payload && (Array.isArray(payload.todayCards) || Array.isArray(payload.todayBoms) || Array.isArray(payload.exceptions))) {
          return normalizeLiveDispatchPayload(payload as unknown as Record<string, unknown>);
        }
        failureReason = `CRM endpoint (${url}) returned unexpected JSON format.`;
      } else {
        const bodyText = await res.text().catch(() => '');
        failureReason = `CRM endpoint (${url}) returned HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 180)}` : ''}`;
      }
    }
  } catch (err) {
    failureReason = `CRM fetch failed: ${err instanceof Error ? err.message : String(err)}`;
  }

  console.error('[MD Dispatch Report] Live CRM fetch failed:', failureReason);
  if (!allowSample) {
    throw new Error(`Refusing to send sample data — ${failureReason}`);
  }

  return {
    ...SAMPLE_MD_DISPATCH_DATA,
    dateTimeLabel: `${formatIstDateTimeLabel()} | SAMPLE`,
    isSample: true,
  };
}

export async function fetchLiveInwardReportData(
  accountId: string,
  reportDateIst?: string
): Promise<InwardReportData | null> {
  try {
    const { rows } = await query<{
      base_url: string | null;
      auth_type: string;
      encrypted_credentials: string | null;
    }>(
      `SELECT base_url, auth_type, encrypted_credentials
       FROM public.integrations
       WHERE account_id = $1 AND is_enabled = true
       ORDER BY (name = 'Businz_CRM') DESC, created_at ASC
       LIMIT 1`,
      [accountId]
    );
    const integration = rows[0];
    if (!integration?.base_url) return null;
    let creds: Record<string, unknown> = {};
    if (integration.encrypted_credentials) {
      try {
        creds = JSON.parse(decrypt(integration.encrypted_credentials)) as Record<string, unknown>;
      } catch {
        creds = {};
      }
    }
    const headers = buildAuthHeaders(integration.auth_type, creds);
    const base = `${integration.base_url.replace(/\/+$/, '')}/api/external/v1/inward/daily-report`;
    const url = reportDateIst ? `${base}?reportDate=${encodeURIComponent(reportDateIst)}` : base;
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { data?: InwardReportData } | InwardReportData;
    const payload = 'data' in json && json.data ? json.data : (json as InwardReportData);
    if (!payload || !Array.isArray(payload.todayRows) || !Array.isArray(payload.pendingRows)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export async function fetchLivePettyCashReportData(
  reportDateIst?: string
): Promise<PettyCashReportData | null> {
  // 1. Primary: live HRMS HTTP endpoint (when configured)
  const baseUrl = (process.env.HRMS_API_URL || 'https://hrms.businz.com').replace(/\/+$/, '');
  const apiKey = (process.env.HRMS_API_KEY || '').trim();
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (apiKey) headers['x-api-key'] = apiKey;
  try {
    const base = `${baseUrl}/api/external/v1/petty-cash/daily-report`;
    const url = reportDateIst ? `${base}?reportDate=${encodeURIComponent(reportDateIst)}` : base;
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const json = (await res.json()) as { data?: PettyCashReportData } | PettyCashReportData;
      const payload = 'data' in json && json.data ? json.data : (json as PettyCashReportData);
      if (payload && Array.isArray(payload.expenseRows) && Array.isArray(payload.inwardRows)) {
        return payload;
      }
    }
  } catch {
    // Fall through to local live snapshot
  }

  // 2. Fallback: live read-only JSON snapshot exported directly from businz_hrms_postgres
  const snapshotPath =
    process.env.HRMS_PETTY_CASH_SNAPSHOT_PATH ||
    '/var/www/businzcalls-m924-prod/petty-cash-live.json';
  try {
    const raw = await readFile(snapshotPath, 'utf8');
    const json = JSON.parse(raw) as { data?: PettyCashReportData } | PettyCashReportData;
    const payload = 'data' in json && json.data ? json.data : (json as PettyCashReportData);
    if (payload && Array.isArray(payload.expenseRows) && Array.isArray(payload.inwardRows)) {
      return payload;
    }
  } catch {
    // Snapshot not present yet
  }
  return null;
}

export async function storeMdDispatchArtifact(
  accountId: string,
  filename: string,
  pdfBytes: Buffer
): Promise<string> {
  await ensureMdDispatchSchema();
  const token = randomBytes(24).toString('hex');
  // Lazily purge expired PDF links and expire new links after 24 hours.
  await runServiceQuery(
    'worker',
    `DELETE FROM public.md_dispatch_report_artifacts WHERE expires_at <= now()`
  ).catch(() => {});
  await runServiceQuery(
    'worker',
    `INSERT INTO public.md_dispatch_report_artifacts (token, account_id, filename, pdf_bytes, expires_at)
     VALUES ($1, $2, $3, $4, now() + interval '24 hours')`,
    [token, accountId, filename, pdfBytes]
  );
  return token;
}

export async function loadMdDispatchArtifact(
  token: string
): Promise<{ filename: string; pdfBytes: Buffer } | null> {
  await ensureMdDispatchSchema();
  const { rows } = await runServiceQuery<{ filename: string; pdf_bytes: Buffer }>(
    'worker',
    `SELECT filename, pdf_bytes
     FROM public.md_dispatch_report_artifacts
     WHERE token = $1 AND expires_at > now()
     LIMIT 1`,
    [token]
  );
  if (!rows[0]) return null;
  return { filename: rows[0].filename, pdfBytes: rows[0].pdf_bytes };
}

export async function sendMdDispatchReportNow(
  accountId: string,
  options?: {
    baseUrl?: string;
    overridePhones?: string[];
    markDailySent?: boolean;
    deliveryMode?: MdDispatchDeliveryMode;
  }
): Promise<{ sentCount: number; filename: string; isSample: boolean; errors: string[] }> {
  const settings = await getMdDispatchSettings(accountId);
  const phones = options?.overridePhones?.length ? options.overridePhones : settings.recipientPhones;
  if (phones.length === 0) {
    throw new Error('At least one recipient WhatsApp number is required.');
  }
  const deliveryMode: MdDispatchDeliveryMode =
    options?.deliveryMode === 'template' || options?.deliveryMode === 'document'
      ? options.deliveryMode
      : settings.deliveryMode || 'document';

  const { dateIst } = getIstDateAndTime();
  const { reportDateIst, displayReportDate, isPreviousDay } = resolveReportDateIst(
    settings.sendTimeIst
  );
  const [data, inwardData, pettyCashData] = await Promise.all([
    fetchMdDispatchReportData(accountId, settings.crmEndpointPath, reportDateIst),
    fetchLiveInwardReportData(accountId, reportDateIst),
    fetchLivePettyCashReportData(reportDateIst),
  ]);
  const pdfData: MdDispatchReportData = {
    ...data,
    dateTimeLabel: isPreviousDay
      ? `${displayReportDate} · Previous day report`
      : data.dateTimeLabel,
  };
  const pdfBuffer = await generateMdDispatchPdfBuffer(pdfData, {
    inward: inwardData,
    pettyCash: pettyCashData,
  });
  const filename = `VRMSTRUCTURES_MD_Daily_Report_${reportDateIst}.pdf`;
  const token = await storeMdDispatchArtifact(accountId, filename, pdfBuffer);

  const origin =
    options?.baseUrl?.replace(/\/+$/, '') ||
    process.env.NEXT_PUBLIC_APP_URL?.replace(/\/+$/, '') ||
    'https://calls.businz.com';
  const mediaUrl = `${origin}/api/reports/md-dispatch/public/${token}`;

  // Check if an approved Meta Document-header template exists so daily delivery
  // works 24/7 even outside Meta's 24-hour customer reply window (avoids 131047).
  const tplRes = await query<{ name: string; language: string }>(
    `SELECT name, language
     FROM public.message_templates
     WHERE account_id = $1
       AND name = 'md_daily_dispatch_report'
       AND UPPER(status) = 'APPROVED'
     ORDER BY updated_at DESC
     LIMIT 1`,
    [accountId]
  ).catch(() => null);
  const approvedTemplate = tplRes?.rows[0] ?? null;
  const displayDate = displayReportDate;

  let sentCount = 0;
  const errors: string[] = [];

  for (let i = 0; i < phones.length; i++) {
    const rawPhone = phones[i];
    if (i > 0 && deliveryMode === 'template') {
      // Brief pause between paid template calls so Meta billing doesn't reject simultaneous sends with 131042.
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }
    try {
      const resolved = await resolveConversationByPhone(accountId, rawPhone, null, {
        whatsappConfigId: settings.fromWhatsappConfigId,
      });

      if (deliveryMode === 'template') {
        if (!approvedTemplate) {
          throw new Error(
            'Approved template "md_daily_dispatch_report" not found. Switch to Normal Message to send as a PDF.'
          );
        }
        await sendMessageToConversation(accountId, {
          conversationId: resolved.conversationId,
          whatsappConfigId: resolved.whatsappConfigId,
          messageType: 'template',
          templateName: approvedTemplate.name,
          templateLanguage: approvedTemplate.language,
          mediaUrl,
          filename,
          templateParams: [displayDate],
          templateMessageParams: {
            headerMediaUrl: mediaUrl,
            body: [displayDate],
          },
        });
      } else {
        await sendMessageToConversation(accountId, {
          conversationId: resolved.conversationId,
          whatsappConfigId: resolved.whatsappConfigId,
          messageType: 'document',
          mediaUrl,
          filename,
          contentText: `MD Daily Dispatch Control Report (${displayDate})${data.isSample ? ' [Sample]' : ''}`,
        });
      }
      sentCount++;
    } catch (err) {
      errors.push(`${rawPhone}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  await runServiceQuery(
    'worker',
    `UPDATE public.md_dispatch_report_settings
     SET last_sent_at = now(),
         last_sent_date_ist = CASE WHEN $2 THEN $3 ELSE last_sent_date_ist END,
         last_status = $4,
         last_error = $5,
         updated_at = now()
     WHERE account_id = $1`,
    [
      accountId,
      Boolean(options?.markDailySent && sentCount > 0),
      dateIst,
      sentCount > 0 ? 'sent' : 'failed',
      errors.length > 0 ? errors.join('; ') : null,
    ]
  );

  return { sentCount, filename, isSample: data.isSample, errors };
}

export async function runDueMdDispatchReports(): Promise<{
  checked: number;
  sent: number;
  errors: string[];
}> {
  await ensureMdDispatchSchema();
  const { dateIst, timeIst } = getIstDateAndTime();
  const { rows } = await runServiceQuery<{ account_id: string }>(
    'worker',
    `SELECT account_id
     FROM public.md_dispatch_report_settings
     WHERE enabled = true
       AND send_time_ist <= $1
       AND (last_sent_date_ist IS NULL OR last_sent_date_ist <> $2)`,
    [timeIst, dateIst]
  );

  let sent = 0;
  const errors: string[] = [];
  for (const row of rows) {
    try {
      const res = await runWithTenantScopeSafe(
        { accountId: row.account_id },
        () => sendMdDispatchReportNow(row.account_id, { markDailySent: true })
      );
      if (res.sentCount > 0) sent++;
      if (res.errors.length > 0) errors.push(...res.errors);
    } catch (err) {
      errors.push(`${row.account_id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { checked: rows.length, sent, errors };
}
