import crypto from 'node:crypto';
import { withTenantTransaction } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import { buildAuthHeaders } from '@/lib/integrations/auth-headers';
import { safeIntegrationFetch, validateIntegrationTargetUrl } from '@/lib/integrations/ssrf-fetch';
import { normalizePhoneDigits } from '@/lib/leads/intent-and-extraction';

export type QuotationAutomationMode =
  | 'disabled'
  | 'test_only'
  | 'draft_only'
  | 'approval_required'
  | 'automatic';

export interface QuotationAutomationSettings {
  accountId: string;
  mode: QuotationAutomationMode;
  ownerAuthorizedAutomatic: boolean;
  integrationId: string | null;
  createOnPriceEnquiry: boolean;
  requireHumanApproval: boolean;
  defaultPaymentTerms: string;
  defaultValidityDays: number;
}

export interface QuotationLineInput {
  code: string;
  quantity: number;
}

export interface ConversationCrmQuotationRecord {
  id: string;
  accountId: string;
  conversationId: string;
  integrationId: string | null;
  crmQuotationId: string | null;
  crmQuotationNumber: string | null;
  crmLeadId: string | null;
  crmCustomerId: string | null;
  lineItems: unknown[];
  subtotal: number;
  taxAmount: number;
  totalAmount: number;
  currency: string;
  quotationStatus: string;
  approvalStatus: string;
  syncStatus: string;
  idempotencyKey: string;
  lastSyncedAt: string | null;
  lastError: string | null;
}

export async function getQuotationAutomationSettings(
  accountId: string
): Promise<QuotationAutomationSettings> {
  const defaults: QuotationAutomationSettings = {
    accountId,
    mode: 'disabled',
    ownerAuthorizedAutomatic: false,
    integrationId: null,
    createOnPriceEnquiry: false,
    requireHumanApproval: true,
    defaultPaymentTerms: '100% Advance against Proforma Invoice',
    defaultValidityDays: 15,
  };
  try {
    return await withTenantTransaction({ accountId }, async (client) => {
      const { rows } = await client.query<{
        mode: QuotationAutomationMode;
        owner_authorized_automatic: boolean;
        integration_id: string | null;
        create_on_price_enquiry: boolean;
        require_human_approval: boolean;
        default_payment_terms: string;
        default_validity_days: number;
      }>(`SELECT * FROM public.quotation_automation_settings WHERE account_id = $1 LIMIT 1`, [
        accountId,
      ]);
      const r = rows[0];
      if (!r) return defaults;
      return {
        accountId,
        mode: r.mode,
        ownerAuthorizedAutomatic: r.owner_authorized_automatic,
        integrationId: r.integration_id,
        createOnPriceEnquiry: r.create_on_price_enquiry,
        requireHumanApproval: r.require_human_approval,
        defaultPaymentTerms: r.default_payment_terms,
        defaultValidityDays: r.default_validity_days,
      };
    });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === '42P01' || code === '42703') return defaults;
    throw err;
  }
}

export async function saveQuotationAutomationSettings(
  accountId: string,
  role: string,
  patch: Partial<QuotationAutomationSettings>
): Promise<QuotationAutomationSettings> {
  const current = await getQuotationAutomationSettings(accountId);
  const wantsAuto = patch.mode === 'automatic' || patch.ownerAuthorizedAutomatic === true;
  if (wantsAuto && role !== 'owner') {
    throw new Error('Only the workspace owner can authorize automatic CRM quotation submission.');
  }
  const next: QuotationAutomationSettings = {
    ...current,
    ...patch,
    accountId,
    ownerAuthorizedAutomatic:
      role === 'owner'
        ? (patch.ownerAuthorizedAutomatic ?? (patch.mode === 'automatic' ? true : current.ownerAuthorizedAutomatic))
        : current.ownerAuthorizedAutomatic,
  };
  await withTenantTransaction({ accountId }, async (client) => {
    await client.query(
      `INSERT INTO public.quotation_automation_settings (
         account_id, mode, owner_authorized_automatic, integration_id,
         create_on_price_enquiry, require_human_approval, default_payment_terms, default_validity_days, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
       ON CONFLICT (account_id) DO UPDATE SET
         mode = EXCLUDED.mode,
         owner_authorized_automatic = EXCLUDED.owner_authorized_automatic,
         integration_id = EXCLUDED.integration_id,
         create_on_price_enquiry = EXCLUDED.create_on_price_enquiry,
         require_human_approval = EXCLUDED.require_human_approval,
         default_payment_terms = EXCLUDED.default_payment_terms,
         default_validity_days = EXCLUDED.default_validity_days,
         updated_at = NOW()`,
      [
        accountId,
        next.mode,
        next.ownerAuthorizedAutomatic,
        next.integrationId,
        next.createOnPriceEnquiry,
        next.requireHumanApproval,
        next.defaultPaymentTerms,
        next.defaultValidityDays,
      ]
    );
  });
  return next;
}

export async function getConversationCrmQuotation(
  accountId: string,
  conversationId: string
): Promise<ConversationCrmQuotationRecord | null> {
  try {
    return await withTenantTransaction({ accountId }, async (client) => {
      const { rows } = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.conversation_crm_quotations
         WHERE account_id = $1 AND conversation_id = $2
         ORDER BY updated_at DESC LIMIT 1`,
        [accountId, conversationId]
      );
      const r = rows[0];
      if (!r) return null;
      return {
        id: String(r.id),
        accountId: String(r.account_id),
        conversationId: String(r.conversation_id),
        integrationId: r.integration_id ? String(r.integration_id) : null,
        crmQuotationId: r.crm_quotation_id ? String(r.crm_quotation_id) : null,
        crmQuotationNumber: r.crm_quotation_number ? String(r.crm_quotation_number) : null,
        crmLeadId: r.crm_lead_id ? String(r.crm_lead_id) : null,
        crmCustomerId: r.crm_customer_id ? String(r.crm_customer_id) : null,
        lineItems: Array.isArray(r.line_items) ? r.line_items : [],
        subtotal: Number(r.subtotal ?? 0),
        taxAmount: Number(r.tax_amount ?? 0),
        totalAmount: Number(r.total_amount ?? 0),
        currency: String(r.currency ?? 'INR'),
        quotationStatus: String(r.quotation_status ?? 'Draft'),
        approvalStatus: String(r.approval_status ?? 'Pending'),
        syncStatus: String(r.sync_status ?? 'pending'),
        idempotencyKey: String(r.idempotency_key),
        lastSyncedAt: r.last_synced_at ? String(r.last_synced_at) : null,
        lastError: r.last_error ? String(r.last_error) : null,
      };
    });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === '42P01' || code === '42703') return null;
    throw err;
  }
}

function toRestBase(baseUrl: string): string {
  const t = baseUrl.trim().replace(/\/+$/, '');
  return t.endsWith('/api/mcp') ? `${t.slice(0, -'/api/mcp'.length)}/api/external/v1` : t;
}

async function loadCrmAuth(accountId: string, integrationId: string) {
  return withTenantTransaction({ accountId }, async (client) => {
    const { rows } = await client.query<{
      id: string;
      base_url: string;
      auth_type: string;
      encrypted_credentials: string | null;
      credentials: string | null;
      custom_headers: Record<string, string> | null;
      is_enabled: boolean;
      revoked_at: string | null;
    }>(
      `SELECT id, base_url, auth_type, encrypted_credentials, credentials, custom_headers, is_enabled, revoked_at
       FROM public.integrations WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [integrationId, accountId]
    );
    const row = rows[0];
    if (!row || !row.is_enabled || row.revoked_at) return null;
    const rawCreds = row.encrypted_credentials ?? row.credentials;
    let parsed: Record<string, string> = {};
    if (rawCreds) {
      try {
        parsed = JSON.parse(decrypt(rawCreds)) as Record<string, string>;
      } catch {
        parsed = {};
      }
    }
    return {
      restBaseUrl: toRestBase(row.base_url),
      headers: { ...(row.custom_headers ?? {}), ...buildAuthHeaders(row.auth_type, parsed) },
    };
  });
}

export async function processQuotationRequest(params: {
  accountId: string;
  conversationId: string;
  customerName?: string | null;
  phone: string;
  email?: string | null;
  gstin?: string | null;
  deliveryAddress?: string | null;
  billingAddress?: string | null;
  leadId?: string | null;
  customerId?: string | null;
  items: QuotationLineInput[];
  discountRequested?: boolean;
  forceSubmit?: boolean;
}): Promise<{
  status: 'skipped_disabled' | 'test_only' | 'pending_approval' | 'draft' | 'failed';
  record?: ConversationCrmQuotationRecord | null;
  error?: string;
}> {
  const settings = await getQuotationAutomationSettings(params.accountId);
  const effectiveMode = params.forceSubmit ? 'automatic' : settings.mode;
  if (effectiveMode === 'disabled') {
    return { status: 'skipped_disabled', error: 'Quotation automation is disabled.' };
  }
  if (effectiveMode === 'test_only') {
    return { status: 'test_only' };
  }
  if (!settings.integrationId) {
    return { status: 'failed', error: 'No CRM integration configured for quotations.' };
  }
  const phoneDigits = normalizePhoneDigits(params.phone);
  if (!phoneDigits || phoneDigits.length < 10) {
    return { status: 'failed', error: 'Valid 10-digit customer phone is required.' };
  }
  if (!params.items.length) {
    return { status: 'failed', error: 'At least one product line item is required.' };
  }

  const auth = await loadCrmAuth(params.accountId, settings.integrationId);
  if (!auth) {
    return { status: 'failed', error: 'CRM integration is disabled or revoked.' };
  }

  const normItems = params.items.map((i) => ({ code: i.code.trim(), quantity: Math.floor(i.quantity) }));
  const idemHash = crypto.createHash('sha1').update(`${phoneDigits}:${JSON.stringify(normItems)}`).digest('hex').slice(0, 10);
  const idempotencyKey = `qtn:${params.accountId}:${params.conversationId}:${idemHash}`;

  const existing = await getConversationCrmQuotation(params.accountId, params.conversationId);
  const isRevision = Boolean(existing?.crmQuotationNumber && existing.idempotencyKey !== idempotencyKey);

  try {
    const endpoint = isRevision
      ? `/quotations/${encodeURIComponent(existing!.crmQuotationNumber!)}/revise`
      : '/quotations/requests';
    const url = await validateIntegrationTargetUrl(auth.restBaseUrl, endpoint);
    const res = await safeIntegrationFetch(url, {
      method: 'POST',
      headers: {
        ...auth.headers,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        phone: phoneDigits,
        customerName: params.customerName || undefined,
        email: params.email || undefined,
        gstin: params.gstin || undefined,
        deliveryAddress: params.deliveryAddress || undefined,
        billingAddress: params.billingAddress || undefined,
        leadId: params.leadId || undefined,
        customerId: params.customerId || undefined,
        paymentTerms: settings.defaultPaymentTerms,
        discountRequested: Boolean(params.discountRequested),
        items: normItems,
        idempotencyKey,
      }),
    });

    if (res.status >= 400) {
      const errMsg = (res.json as { error?: string })?.error || `CRM rejected quotation (${res.status})`;
      return { status: 'failed', error: errMsg };
    }

    const qData = (res.json as { data?: Record<string, unknown> })?.data ?? {};
    await withTenantTransaction({ accountId: params.accountId }, async (client) => {
      await client.query(
        `INSERT INTO public.conversation_crm_quotations (
           account_id, conversation_id, integration_id, crm_quotation_id, crm_quotation_number,
           crm_lead_id, crm_customer_id, line_items, subtotal, tax_amount, total_amount,
           quotation_status, approval_status, sync_status, idempotency_key, last_synced_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,'pending_approval',$14,NOW(),NOW())
         ON CONFLICT (account_id, idempotency_key) DO UPDATE SET
           crm_quotation_id = EXCLUDED.crm_quotation_id,
           crm_quotation_number = EXCLUDED.crm_quotation_number,
           line_items = EXCLUDED.line_items,
           subtotal = EXCLUDED.subtotal,
           tax_amount = EXCLUDED.tax_amount,
           total_amount = EXCLUDED.total_amount,
           quotation_status = EXCLUDED.quotation_status,
           approval_status = EXCLUDED.approval_status,
           sync_status = EXCLUDED.sync_status,
           last_synced_at = NOW(),
           updated_at = NOW()`,
        [
          params.accountId,
          params.conversationId,
          settings.integrationId,
          String(qData.id || qData.reference || ''),
          String(qData.reference || qData.id || ''),
          params.leadId ?? null,
          params.customerId ?? null,
          JSON.stringify(qData.items ?? normItems),
          Number(qData.subtotal ?? 0),
          Number(qData.taxAmount ?? 0),
          Number(qData.totalAmount ?? 0),
          String(qData.status ?? 'Draft'),
          String(qData.approvalStatus ?? 'Pending'),
          idempotencyKey,
        ]
      );
    });

    const record = await getConversationCrmQuotation(params.accountId, params.conversationId);
    return { status: 'pending_approval', record };
  } catch (err) {
    return { status: 'failed', error: err instanceof Error ? err.message : 'CRM quotation error' };
  }
}

export async function fetchApprovedQuotationPdf(params: {
  accountId: string;
  integrationId: string;
  reference: string;
  phone: string;
}): Promise<{ ok: boolean; status: number; buffer?: Buffer; error?: string }> {
  const auth = await loadCrmAuth(params.accountId, params.integrationId);
  if (!auth) return { ok: false, status: 403, error: 'CRM integration disabled or revoked' };
  const phoneDigits = normalizePhoneDigits(params.phone);
  const url = await validateIntegrationTargetUrl(
    auth.restBaseUrl,
    `/quotations/${encodeURIComponent(params.reference)}/pdf?phone=${encodeURIComponent(phoneDigits)}`
  );
  const res = await fetch(url, { method: 'GET', redirect: 'manual', headers: auth.headers });
  if (!res.ok) {
    const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
    return { ok: false, status: res.status, error: errJson?.error || `PDF unavailable (${res.status})` };
  }
  const arr = await res.arrayBuffer();
  return { ok: true, status: 200, buffer: Buffer.from(arr) };
}
