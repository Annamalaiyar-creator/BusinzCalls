import crypto from 'node:crypto';
import { withTenantTransaction } from '@/lib/db/pool';
import { normalizePhoneDigits } from '@/lib/leads/intent-and-extraction';
import { fetchApprovedQuotationPdf } from '@/lib/quotations/automation-service';

export interface IntegrationAutomationRule {
  id: string;
  accountId: string;
  integrationId: string | null;
  name: string;
  triggerEvent: string;
  conditions: Record<string, unknown>;
  actionType: string;
  templateName: string | null;
  messageTemplate: string | null;
  documentType: string | null;
  requireApproval: boolean;
  isEnabled: boolean;
}

export interface IntegrationAutomationRun {
  id: string;
  accountId: string;
  ruleId: string | null;
  inboundEventId: string | null;
  integrationId: string | null;
  eventType: string;
  customerPhone: string | null;
  status: string;
  documentStatus: string | null;
  notificationStatus: string | null;
  dryRunPayload: Record<string, unknown>;
  retryCount: number;
  failureReason: string | null;
  createdAt: string;
}

export async function listAutomationRules(accountId: string): Promise<IntegrationAutomationRule[]> {
  try {
    return await withTenantTransaction({ accountId }, async (client) => {
      const { rows } = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.integration_automation_rules WHERE account_id = $1 ORDER BY created_at DESC`,
        [accountId]
      );
      return rows.map((r) => ({
        id: String(r.id),
        accountId: String(r.account_id),
        integrationId: r.integration_id ? String(r.integration_id) : null,
        name: String(r.name),
        triggerEvent: String(r.trigger_event),
        conditions: (r.conditions as Record<string, unknown>) ?? {},
        actionType: String(r.action_type),
        templateName: r.template_name ? String(r.template_name) : null,
        messageTemplate: r.message_template ? String(r.message_template) : null,
        documentType: r.document_type ? String(r.document_type) : null,
        requireApproval: Boolean(r.require_approval),
        isEnabled: Boolean(r.is_enabled),
      }));
    });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === '42P01' || code === '42703') return [];
    throw err;
  }
}

export async function createAutomationRule(
  accountId: string,
  input: Omit<IntegrationAutomationRule, 'id' | 'accountId'>
): Promise<IntegrationAutomationRule> {
  return withTenantTransaction({ accountId }, async (client) => {
    const { rows } = await client.query<Record<string, unknown>>(
      `INSERT INTO public.integration_automation_rules (
         account_id, integration_id, name, trigger_event, conditions,
         action_type, template_name, message_template, document_type,
         require_approval, is_enabled
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        accountId,
        input.integrationId,
        input.name,
        input.triggerEvent,
        JSON.stringify(input.conditions ?? {}),
        input.actionType,
        input.templateName,
        input.messageTemplate,
        input.documentType,
        input.requireApproval,
        input.isEnabled ?? false,
      ]
    );
    const r = rows[0];
    return {
      id: String(r.id),
      accountId: String(r.account_id),
      integrationId: r.integration_id ? String(r.integration_id) : null,
      name: String(r.name),
      triggerEvent: String(r.trigger_event),
      conditions: (r.conditions as Record<string, unknown>) ?? {},
      actionType: String(r.action_type),
      templateName: r.template_name ? String(r.template_name) : null,
      messageTemplate: r.message_template ? String(r.message_template) : null,
      documentType: r.document_type ? String(r.document_type) : null,
      requireApproval: Boolean(r.require_approval),
      isEnabled: Boolean(r.is_enabled),
    };
  });
}

export async function listAutomationRuns(accountId: string): Promise<IntegrationAutomationRun[]> {
  try {
    return await withTenantTransaction({ accountId }, async (client) => {
      const { rows } = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.integration_automation_runs WHERE account_id = $1 ORDER BY created_at DESC LIMIT 50`,
        [accountId]
      );
      return rows.map((r) => ({
        id: String(r.id),
        accountId: String(r.account_id),
        ruleId: r.rule_id ? String(r.rule_id) : null,
        inboundEventId: r.inbound_event_id ? String(r.inbound_event_id) : null,
        integrationId: r.integration_id ? String(r.integration_id) : null,
        eventType: String(r.event_type),
        customerPhone: r.customer_phone ? String(r.customer_phone) : null,
        status: String(r.status),
        documentStatus: r.document_status ? String(r.document_status) : null,
        notificationStatus: r.notification_status ? String(r.notification_status) : null,
        dryRunPayload: (r.dry_run_payload as Record<string, unknown>) ?? {},
        retryCount: Number(r.retry_count ?? 0),
        failureReason: r.failure_reason ? String(r.failure_reason) : null,
        createdAt: String(r.created_at),
      }));
    });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === '42P01' || code === '42703') return [];
    throw err;
  }
}

export const PERMITTED_TEMPLATE_PLACEHOLDERS = [
  'customerName',
  'companyName',
  'quotationReference',
  'invoiceNumber',
  'orderNumber',
  'paymentAmount',
  'dispatchDate',
  'transportName',
  'lrReference',
  'projectStatus',
  'trackingUrl',
  'assignedEmployeeName',
  'reference',
] as const;

export function renderValidatedTemplate(
  template: string,
  data: Record<string, unknown>
): { rendered: string; unresolved: string[] } {
  const unresolved: string[] = [];
  const rendered = template.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => {
    if (!PERMITTED_TEMPLATE_PLACEHOLDERS.includes(key as (typeof PERMITTED_TEMPLATE_PLACEHOLDERS)[number])) {
      unresolved.push(key);
      return '';
    }
    const val = data[key] ?? (key === 'quotationReference' ? data.reference : undefined);
    if (val === undefined || val === null || String(val).trim() === '') {
      unresolved.push(key);
      return '';
    }
    return String(val).trim();
  });
  return { rendered: rendered.replace(/\s+/g, ' ').trim(), unresolved };
}

function matchesConditions(conditions: Record<string, unknown>, data: Record<string, unknown>): boolean {
  for (const [k, expected] of Object.entries(conditions || {})) {
    if (expected === undefined || expected === null || expected === '') continue;
    if (String(data[k] ?? '').toLowerCase() !== String(expected).toLowerCase()) {
      return false;
    }
  }
  return true;
}

export async function evaluateAutomationRulesForInboundEvent(params: {
  accountId: string;
  integrationId: string;
  inboundEventId: string;
  externalEventId: string;
  eventType: string;
  payload: Record<string, unknown>;
}): Promise<void> {
  const rules = (await listAutomationRules(params.accountId)).filter(
    (r) =>
      r.isEnabled &&
      r.triggerEvent === params.eventType &&
      (!r.integrationId || r.integrationId === params.integrationId)
  );
  if (rules.length === 0) return;

  const data =
    params.payload.data && typeof params.payload.data === 'object'
      ? (params.payload.data as Record<string, unknown>)
      : params.payload;
  const rawPhone = typeof data.phone === 'string' ? data.phone : '';
  const phoneDigits = normalizePhoneDigits(rawPhone);
  const reference = typeof data.reference === 'string' ? data.reference : (typeof data.leadNumber === 'string' ? data.leadNumber : '');

  for (const rule of rules) {
    if (!matchesConditions(rule.conditions, data)) continue;

    const tStart = Date.now();
    const idemKey = `run:${rule.id}:${params.externalEventId}`;
    let status: string = rule.requireApproval ? 'awaiting_approval' : 'completed';
    let docStatus: string | null = null;
    let notifStatus: string | null = 'dry_run_prepared';
    let failureReason: string | null = null;
    let pdfSizeBytes = 0;

    // Check customer opt-out in contacts if phone present
    if (phoneDigits) {
      const optOut = await withTenantTransaction({ accountId: params.accountId }, async (client) => {
        const res = await client.query<{ opted_out?: boolean }>(
          `SELECT COALESCE((custom_fields->>'opted_out')::boolean, false) AS opted_out
           FROM public.contacts WHERE account_id = $1 AND regexp_replace(COALESCE(phone,''), '\\D', '', 'g') LIKE $2 LIMIT 1`,
          [params.accountId, `%${phoneDigits}`]
        ).catch(() => ({ rows: [] }));
        return Boolean(res.rows[0]?.opted_out);
      });
      if (optOut) {
        status = 'cancelled';
        notifStatus = 'blocked_opt_out';
        failureReason = 'Customer opted out of automated WhatsApp messages';
      }
    } else {
      status = 'failed';
      notifStatus = 'rejected_unverified_recipient';
      failureReason = 'Missing verified customer phone number';
    }

    // Retrieve official approved document if requested (never unapproved)
    if (status !== 'cancelled' && status !== 'failed' && rule.documentType === 'quotation_pdf' && reference) {
      const pdfRes = await fetchApprovedQuotationPdf({
        accountId: params.accountId,
        integrationId: params.integrationId,
        reference,
        phone: phoneDigits,
      });
      if (!pdfRes.ok || !pdfRes.buffer) {
        status = 'failed';
        docStatus = `blocked_${pdfRes.status}`;
        notifStatus = 'skipped';
        failureReason = pdfRes.error || 'Approved document unavailable';
      } else {
        pdfSizeBytes = pdfRes.buffer.length;
        docStatus = 'approved_pdf_verified';
      }
    }

    const { rendered: renderedMsg } = renderValidatedTemplate(
      rule.messageTemplate || `Update for {{reference}}`,
      { ...data, reference: reference || 'your enquiry', customerName: data.customerName || 'Customer' }
    );
    const processingMs = Date.now() - tStart;

    await withTenantTransaction({ accountId: params.accountId }, async (client) => {
      await client.query(
        `INSERT INTO public.integration_automation_runs (
           account_id, rule_id, inbound_event_id, integration_id, event_type, customer_phone,
           status, document_status, notification_status, dry_run_payload, failure_reason,
           idempotency_key, company_name, record_reference, processing_ms
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15)
         ON CONFLICT (account_id, idempotency_key) DO NOTHING`,
        [
          params.accountId,
          rule.id,
          params.inboundEventId,
          params.integrationId,
          params.eventType,
          phoneDigits || null,
          status,
          docStatus,
          notifStatus,
          JSON.stringify({
            dryRun: true,
            whatsappSent: false,
            templateName: rule.templateName,
            message: renderedMsg,
            reference,
            pdfSizeBytes,
            hash: crypto.createHash('sha1').update(idemKey).digest('hex').slice(0, 8),
          }),
          failureReason,
          idemKey,
          typeof data.companyName === 'string' ? data.companyName : null,
          reference || null,
          processingMs,
        ]
      );
    });
  }
}
