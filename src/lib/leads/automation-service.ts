import crypto from 'node:crypto';
import { withTenantTransaction } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import { buildAuthHeaders } from '@/lib/integrations/auth-headers';
import { safeIntegrationFetch, validateIntegrationTargetUrl } from '@/lib/integrations/ssrf-fetch';
import {
  classifyCustomerIntent,
  extractLeadFields,
  normalizePhoneDigits,
  QUALIFYING_SALES_INTENTS,
  type CustomerIntent,
  type ExtractedLeadFields,
} from './intent-and-extraction';
import type { ConversationSalesContext } from '@/lib/ai/sales-context';

export type LeadAutomationMode = 'disabled' | 'test_only' | 'approval_required' | 'automatic';
export type LeadAssignmentMode =
  | 'unassigned'
  | 'crm_default'
  | 'specific_employee'
  | 'existing_customer_owner'
  | 'department'
  | 'round_robin';

export interface LeadAutomationSettings {
  accountId: string;
  mode: LeadAutomationMode;
  ownerAuthorizedAutomatic: boolean;
  integrationId: string | null;
  participatingAgentIds: string[];
  qualifyingIntents: CustomerIntent[];
  minimumRequiredFields: string[];
  duplicateRule: string;
  assignmentMode: LeadAssignmentMode;
  defaultEmployeeId: string | null;
  defaultEmployeeName: string | null;
  leadSource: string;
  priorityRule: string;
  requireHumanApproval: boolean;
}

export interface ConversationCrmLeadRecord {
  id: string;
  accountId: string;
  conversationId: string;
  integrationId: string | null;
  crmLeadId: string | null;
  crmLeadNumber: string | null;
  crmCustomerId: string | null;
  intent: string | null;
  extractedFields: ExtractedLeadFields;
  leadStatus: string;
  assignedEmployeeId: string | null;
  assignedEmployeeName: string | null;
  assignmentStatus: 'unassigned' | 'assigned' | 'pending';
  syncStatus: 'synced' | 'pending' | 'approval_required' | 'failed' | 'disabled';
  automationDisabledForConversation: boolean;
  idempotencyKey: string;
  lastSyncedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export async function getLeadAutomationSettings(
  accountId: string
): Promise<LeadAutomationSettings> {
  const defaults: LeadAutomationSettings = {
    accountId,
    mode: 'disabled',
    ownerAuthorizedAutomatic: false,
    integrationId: null,
    participatingAgentIds: [],
    qualifyingIntents: [...QUALIFYING_SALES_INTENTS],
    minimumRequiredFields: ['phone', 'product_requirements'],
    duplicateRule: 'update_same_product_new_for_different',
    assignmentMode: 'unassigned',
    defaultEmployeeId: null,
    defaultEmployeeName: null,
    leadSource: 'BusinzCalls WhatsApp AI',
    priorityRule: 'medium',
    requireHumanApproval: true,
  };
  try {
    return await withTenantTransaction({ accountId }, async (client) => {
      const { rows } = await client.query<{
        mode: LeadAutomationMode;
        owner_authorized_automatic: boolean;
        integration_id: string | null;
        participating_agent_ids: string[] | null;
        qualifying_intents: string[] | null;
        minimum_required_fields: string[] | null;
        duplicate_rule: string;
        assignment_mode: LeadAssignmentMode;
        default_employee_id: string | null;
        default_employee_name: string | null;
        lead_source: string;
        priority_rule: string;
        require_human_approval: boolean;
      }>(`SELECT * FROM public.lead_automation_settings WHERE account_id = $1 LIMIT 1`, [
        accountId,
      ]);
      const r = rows[0];
      if (!r) return defaults;
      return {
        accountId,
        mode: r.mode,
        ownerAuthorizedAutomatic: r.owner_authorized_automatic,
        integrationId: r.integration_id,
        participatingAgentIds: r.participating_agent_ids ?? [],
        qualifyingIntents: (r.qualifying_intents ?? QUALIFYING_SALES_INTENTS) as CustomerIntent[],
        minimumRequiredFields: r.minimum_required_fields ?? ['phone', 'product_requirements'],
        duplicateRule: r.duplicate_rule,
        assignmentMode: r.assignment_mode,
        defaultEmployeeId: r.default_employee_id,
        defaultEmployeeName: r.default_employee_name,
        leadSource: r.lead_source,
        priorityRule: r.priority_rule,
        requireHumanApproval: r.require_human_approval,
      };
    });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === '42P01' || code === '42703') return defaults;
    throw err;
  }
}

export async function saveLeadAutomationSettings(
  accountId: string,
  role: string,
  patch: Partial<LeadAutomationSettings>
): Promise<LeadAutomationSettings> {
  const current = await getLeadAutomationSettings(accountId);
  const wantsAutomatic = patch.mode === 'automatic' || patch.ownerAuthorizedAutomatic === true;
  if (wantsAutomatic && role !== 'owner') {
    throw new Error('Only the workspace owner can authorize automatic CRM lead creation.');
  }

  const next: LeadAutomationSettings = {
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
      `INSERT INTO public.lead_automation_settings (
         account_id, mode, owner_authorized_automatic, integration_id, participating_agent_ids,
         qualifying_intents, minimum_required_fields, duplicate_rule, assignment_mode,
         default_employee_id, default_employee_name, lead_source, priority_rule, require_human_approval, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
       ON CONFLICT (account_id) DO UPDATE SET
         mode = EXCLUDED.mode,
         owner_authorized_automatic = EXCLUDED.owner_authorized_automatic,
         integration_id = EXCLUDED.integration_id,
         participating_agent_ids = EXCLUDED.participating_agent_ids,
         qualifying_intents = EXCLUDED.qualifying_intents,
         minimum_required_fields = EXCLUDED.minimum_required_fields,
         duplicate_rule = EXCLUDED.duplicate_rule,
         assignment_mode = EXCLUDED.assignment_mode,
         default_employee_id = EXCLUDED.default_employee_id,
         default_employee_name = EXCLUDED.default_employee_name,
         lead_source = EXCLUDED.lead_source,
         priority_rule = EXCLUDED.priority_rule,
         require_human_approval = EXCLUDED.require_human_approval,
         updated_at = NOW()`,
      [
        accountId,
        next.mode,
        next.ownerAuthorizedAutomatic,
        next.integrationId,
        next.participatingAgentIds,
        next.qualifyingIntents,
        next.minimumRequiredFields,
        next.duplicateRule,
        next.assignmentMode,
        next.defaultEmployeeId,
        next.defaultEmployeeName,
        next.leadSource,
        next.priorityRule,
        next.requireHumanApproval,
      ]
    );
  });
  return next;
}

export async function getConversationCrmLead(
  accountId: string,
  conversationId: string
): Promise<ConversationCrmLeadRecord | null> {
  try {
    return await withTenantTransaction({ accountId }, async (client) => {
      const { rows } = await client.query<{
        id: string;
        account_id: string;
        conversation_id: string;
        integration_id: string | null;
        crm_lead_id: string | null;
        crm_lead_number: string | null;
        crm_customer_id: string | null;
        intent: string | null;
        extracted_fields: ExtractedLeadFields;
        lead_status: string;
        assigned_employee_id: string | null;
        assigned_employee_name: string | null;
        assignment_status: 'unassigned' | 'assigned' | 'pending';
        sync_status: 'synced' | 'pending' | 'approval_required' | 'failed' | 'disabled';
        automation_disabled_for_conversation: boolean;
        idempotency_key: string;
        last_synced_at: string | null;
        last_error: string | null;
        updated_at: string;
      }>(
        `SELECT * FROM public.conversation_crm_leads
         WHERE account_id = $1 AND conversation_id = $2
         ORDER BY updated_at DESC LIMIT 1`,
        [accountId, conversationId]
      );
      const r = rows[0];
      if (!r) return null;
      return {
        id: r.id,
        accountId: r.account_id,
        conversationId: r.conversation_id,
        integrationId: r.integration_id,
        crmLeadId: r.crm_lead_id,
        crmLeadNumber: r.crm_lead_number,
        crmCustomerId: r.crm_customer_id,
        intent: r.intent,
        extractedFields: r.extracted_fields,
        leadStatus: r.lead_status,
        assignedEmployeeId: r.assigned_employee_id,
        assignedEmployeeName: r.assigned_employee_name,
        assignmentStatus: r.assignment_status,
        syncStatus: r.sync_status,
        automationDisabledForConversation: r.automation_disabled_for_conversation,
        idempotencyKey: r.idempotency_key,
        lastSyncedAt: r.last_synced_at,
        lastError: r.last_error,
        updatedAt: r.updated_at,
      };
    });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === '42P01' || code === '42703') return null;
    throw err;
  }
}

function toRestApiBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/api/mcp')) {
    return `${trimmed.slice(0, -'/api/mcp'.length)}/api/external/v1`;
  }
  return trimmed;
}

async function loadIntegrationAuthForLeadSync(accountId: string, integrationId: string) {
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
    let parsedCreds: Record<string, string> = {};
    if (rawCreds) {
      try {
        parsedCreds = JSON.parse(decrypt(rawCreds)) as Record<string, string>;
      } catch {
        parsedCreds = {};
      }
    }
    return {
      id: row.id,
      restBaseUrl: toRestApiBaseUrl(row.base_url),
      headers: {
        ...(row.custom_headers ?? {}),
        ...buildAuthHeaders(row.auth_type, parsedCreds),
      },
    };
  });
}

export async function processLeadAutomationForConversation(params: {
  accountId: string;
  conversationId: string;
  agentId?: string | null;
  contactName?: string | null;
  contactPhone?: string | null;
  contactEmail?: string | null;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  salesContext?: ConversationSalesContext | null;
  forceSync?: boolean;
}): Promise<{
  status: 'skipped_disabled' | 'skipped_non_qualifying' | 'test_only' | 'approval_required' | 'synced' | 'pending' | 'failed';
  intent: CustomerIntent;
  record?: ConversationCrmLeadRecord | null;
  reason?: string;
}> {
  const settings = await getLeadAutomationSettings(params.accountId);
  const existingRecord = await getConversationCrmLead(params.accountId, params.conversationId);
  if (existingRecord?.automationDisabledForConversation && !params.forceSync) {
    return { status: 'skipped_disabled', intent: 'general_enquiry', reason: 'Disabled for this conversation' };
  }

  const latestUserMsg = [...params.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  const intent = classifyCustomerIntent(latestUserMsg);
  if (!params.forceSync && !settings.qualifyingIntents.includes(intent)) {
    return { status: 'skipped_non_qualifying', intent, reason: `Intent '${intent}' does not qualify` };
  }

  const effectiveMode: LeadAutomationMode = params.forceSync ? 'automatic' : settings.mode;
  if (effectiveMode === 'disabled') {
    return { status: 'skipped_disabled', intent, reason: 'Lead automation is disabled' };
  }

  if (
    !params.forceSync &&
    settings.participatingAgentIds.length > 0 &&
    params.agentId &&
    !settings.participatingAgentIds.includes(params.agentId)
  ) {
    return { status: 'skipped_disabled', intent, reason: 'Agent not enrolled in lead automation' };
  }

  const extracted = extractLeadFields({
    conversationId: params.conversationId,
    contactName: params.contactName,
    contactPhone: params.contactPhone,
    contactEmail: params.contactEmail,
    enquirySource: settings.leadSource,
    messages: params.messages,
    salesContext: params.salesContext,
  });

  const phoneDigits = normalizePhoneDigits(extracted.whatsappPhone);
  const skuKey = (extracted.productSku || 'general').toLowerCase();
  const idempotencyKey = `l1:${params.accountId}:${params.conversationId}:${skuKey}:${crypto
    .createHash('sha1')
    .update(`${phoneDigits}:${skuKey}`)
    .digest('hex')
    .slice(0, 8)}`;

  if (effectiveMode === 'test_only') {
    return { status: 'test_only', intent, reason: 'Test-only mode: CRM not modified' };
  }

  const saveLocalLeadRow = async (fields: {
    crmLeadId?: string | null;
    crmLeadNumber?: string | null;
    crmCustomerId?: string | null;
    assignedEmployeeId?: string | null;
    assignedEmployeeName?: string | null;
    assignmentStatus?: 'unassigned' | 'assigned' | 'pending';
    syncStatus: 'synced' | 'pending' | 'approval_required' | 'failed' | 'disabled';
    lastError?: string | null;
  }) => {
    await withTenantTransaction({ accountId: params.accountId }, async (client) => {
      await client.query(
        `INSERT INTO public.conversation_crm_leads (
           account_id, conversation_id, integration_id, crm_lead_id, crm_lead_number, crm_customer_id,
           intent, extracted_fields, assigned_employee_id, assigned_employee_name,
           assignment_status, sync_status, idempotency_key, last_synced_at, last_error, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,NOW())
         ON CONFLICT (account_id, idempotency_key) DO UPDATE SET
           crm_lead_id = COALESCE(EXCLUDED.crm_lead_id, public.conversation_crm_leads.crm_lead_id),
           crm_lead_number = COALESCE(EXCLUDED.crm_lead_number, public.conversation_crm_leads.crm_lead_number),
           crm_customer_id = COALESCE(EXCLUDED.crm_customer_id, public.conversation_crm_leads.crm_customer_id),
           intent = EXCLUDED.intent,
           extracted_fields = EXCLUDED.extracted_fields,
           assigned_employee_id = COALESCE(EXCLUDED.assigned_employee_id, public.conversation_crm_leads.assigned_employee_id),
           assigned_employee_name = COALESCE(EXCLUDED.assigned_employee_name, public.conversation_crm_leads.assigned_employee_name),
           assignment_status = EXCLUDED.assignment_status,
           sync_status = EXCLUDED.sync_status,
           last_synced_at = CASE WHEN EXCLUDED.sync_status = 'synced' THEN NOW() ELSE public.conversation_crm_leads.last_synced_at END,
           last_error = EXCLUDED.last_error,
           updated_at = NOW()`,
        [
          params.accountId,
          params.conversationId,
          settings.integrationId,
          fields.crmLeadId ?? null,
          fields.crmLeadNumber ?? null,
          fields.crmCustomerId ?? null,
          intent,
          JSON.stringify(extracted),
          fields.assignedEmployeeId ?? null,
          fields.assignedEmployeeName ?? null,
          fields.assignmentStatus ?? 'unassigned',
          fields.syncStatus,
          idempotencyKey,
          fields.syncStatus === 'synced' ? new Date().toISOString() : null,
          fields.lastError ?? null,
        ]
      );
    });
    return getConversationCrmLead(params.accountId, params.conversationId);
  };

  if (effectiveMode === 'approval_required' || (!params.forceSync && !settings.ownerAuthorizedAutomatic)) {
    const rec = await saveLocalLeadRow({ syncStatus: 'approval_required' });
    return { status: 'approval_required', intent, record: rec };
  }

  if (!settings.integrationId) {
    const rec = await saveLocalLeadRow({ syncStatus: 'pending', lastError: 'No CRM integration selected' });
    return { status: 'pending', intent, record: rec, reason: 'No CRM integration selected' };
  }

  if (!phoneDigits || phoneDigits.length < 10) {
    const rec = await saveLocalLeadRow({ syncStatus: 'pending', lastError: 'Valid 10-digit phone required' });
    return { status: 'pending', intent, record: rec, reason: 'Valid 10-digit phone required' };
  }

  const auth = await loadIntegrationAuthForLeadSync(params.accountId, settings.integrationId);
  if (!auth) {
    const rec = await saveLocalLeadRow({ syncStatus: 'pending', lastError: 'CRM integration disabled or revoked' });
    return { status: 'pending', intent, record: rec, reason: 'CRM integration disabled or revoked' };
  }

  try {
    // 1. Search existing customer by normalized phone
    let crmCustomerId: string | null = null;
    try {
      const custUrl = await validateIntegrationTargetUrl(auth.restBaseUrl, `/customers?phone=${encodeURIComponent(phoneDigits)}`);
      const custRes = await safeIntegrationFetch(custUrl, { headers: auth.headers });
      const custData = (custRes.json as { data?: Array<{ id?: string; customerCode?: string }> })?.data;
      if (custRes.status >= 200 && custRes.status < 300 && Array.isArray(custData) && custData[0]) {
        crmCustomerId = custData[0].customerCode || custData[0].id || null;
      }
    } catch {
      // Customer search scope may be omitted — proceed to lead search safely
    }

    // 2. Search active leads for duplicate prevention
    let matchedLead: { id: string; lead_number?: string; product_requirement?: string; assigned_to_name?: string } | null = null;
    const leadsUrl = await validateIntegrationTargetUrl(auth.restBaseUrl, `/leads?phone=${encodeURIComponent(phoneDigits)}`);
    const leadsRes = await safeIntegrationFetch(leadsUrl, { headers: auth.headers });
    const existingLeads = (leadsRes.json as { data?: Array<{ id: string; lead_number?: string; status?: string; product_requirement?: string; assigned_to_name?: string }> })?.data ?? [];
    if (Array.isArray(existingLeads)) {
      matchedLead =
        existingLeads.find((l) => {
          const active = l.status !== 'Closed Lost' && l.status !== 'Converted';
          if (!active) return false;
          if (!extracted.productSku) return true;
          return String(l.product_requirement || '').toLowerCase().includes(extracted.productSku.toLowerCase());
        }) ?? null;
    }

    let crmLeadId: string | null = matchedLead?.id ?? null;
    let crmLeadNumber: string | null = matchedLead?.lead_number ?? null;

    if (matchedLead) {
      // Update existing enquiry
      const patchUrl = await validateIntegrationTargetUrl(auth.restBaseUrl, `/leads/${encodeURIComponent(matchedLead.id)}`);
      const patchRes = await safeIntegrationFetch(patchUrl, {
        method: 'PATCH',
        headers: { ...auth.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productRequirement: extracted.productRequirements,
          location: extracted.deliveryLocation,
          email: extracted.email,
          notes: extracted.requirementDescription,
        }),
      });
      if (patchRes.status >= 400) {
        throw new Error(`CRM lead update rejected (${patchRes.status})`);
      }
    } else {
      // Create new lead with idempotency key
      const createUrl = await validateIntegrationTargetUrl(auth.restBaseUrl, '/leads');
      const createRes = await safeIntegrationFetch(createUrl, {
        method: 'POST',
        headers: {
          ...auth.headers,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          companyName: extracted.companyName || extracted.customerName || `WhatsApp Lead ${phoneDigits}`,
          contactPerson: extracted.customerName || '',
          phone: phoneDigits,
          whatsapp: phoneDigits,
          email: extracted.email || '',
          location: extracted.deliveryLocation || '',
          productRequirement: extracted.productRequirements || '',
          priority: extracted.leadPriority.toUpperCase(),
          source: extracted.enquirySource,
          notes: extracted.requirementDescription || '',
          idempotencyKey,
        }),
      });
      if (createRes.status >= 400) {
        throw new Error(`CRM lead creation rejected (${createRes.status})`);
      }
      const createdData = (createRes.json as { data?: { id?: string; lead_number?: string } })?.data;
      crmLeadId = createdData?.id ?? null;
      crmLeadNumber = createdData?.lead_number ?? null;
    }

    // 3. Optional lead assignment (preserve created lead if assignment fails)
    let assignedId: string | null = null;
    let assignedName: string | null = matchedLead?.assigned_to_name ?? null;
    let assignmentStatus: 'unassigned' | 'assigned' | 'pending' = assignedName ? 'assigned' : 'unassigned';

    if (crmLeadId && settings.assignmentMode === 'specific_employee' && settings.defaultEmployeeId) {
      try {
        const assignUrl = await validateIntegrationTargetUrl(
          auth.restBaseUrl,
          `/leads/${encodeURIComponent(crmLeadId)}/assign`
        );
        const assignRes = await safeIntegrationFetch(assignUrl, {
          method: 'POST',
          headers: { ...auth.headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            employeeCode: settings.defaultEmployeeId,
            reason: `BusinzCalls ${settings.assignmentMode} assignment`,
          }),
        });
        if (assignRes.status >= 200 && assignRes.status < 300) {
          assignedId = settings.defaultEmployeeId;
          assignedName = settings.defaultEmployeeName || settings.defaultEmployeeId;
          assignmentStatus = 'assigned';
        } else {
          assignmentStatus = 'pending';
        }
      } catch {
        assignmentStatus = 'pending';
      }
    }

    const rec = await saveLocalLeadRow({
      crmLeadId,
      crmLeadNumber,
      crmCustomerId,
      assignedEmployeeId: assignedId,
      assignedEmployeeName: assignedName,
      assignmentStatus,
      syncStatus: 'synced',
    });
    return { status: 'synced', intent, record: rec };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'CRM sync failed';
    const rec = await saveLocalLeadRow({ syncStatus: 'pending', lastError: msg });
    return { status: 'pending', intent, record: rec, reason: msg };
  }
}
