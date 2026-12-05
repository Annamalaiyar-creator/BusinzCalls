import { query, withTenantTransaction } from '@/lib/db/pool';
import {
  assertProviderCapability,
  ensureProvidersRegistered,
  isProviderEnabledForWorkspace,
  ProviderCapabilityError,
  requireProviderAdapter,
  type MessagingConnectionContext,
  type ProviderKey,
  type UniversalConnectionMethod,
} from '@/lib/messaging';
import { decrypt } from '@/lib/whatsapp/encryption';
import { isConnectionEligibleForMessaging } from '@/lib/whatsapp/embedded-signup';
import {
  parseInternationalPhone,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import type { MessageTemplate } from '@/types';
import { findOrCreateContact } from '@/lib/api/v1/contacts';

export class BroadcastError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'BroadcastError';
    this.code = code;
    this.status = status;
  }
}

export interface BroadcastRecipientInput {
  to: string;
  params?: string[];
}

export interface CreateBroadcastParams {
  name?: string | null;
  templateName: string;
  templateLanguage?: string | null;
  recipients: BroadcastRecipientInput[];
}

interface PlannedRecipient {
  recipientRowId: string;
  phone: string;
  params: string[];
}

export interface BroadcastPlan {
  broadcastId: string;
  templateName: string;
  templateLanguage: string;
  phoneNumberId: string;
  accessToken: string;
  templateRow: MessageTemplate | null;
  planned: PlannedRecipient[];
  rejected: number;
}

export interface CreatedBroadcastPlan extends BroadcastPlan {
  duplicates: number;
}

const MAX_RECIPIENTS = 1000;

export async function createBroadcast(
  accountId: string,
  auditUserId: string,
  params: CreateBroadcastParams
): Promise<CreatedBroadcastPlan> {
  const { name, templateName, recipients } = params;

  if (!templateName) {
    throw new BroadcastError('bad_request', "'template_name' is required", 400);
  }
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new BroadcastError(
      'bad_request',
      "'recipients' must be a non-empty array of { to, params? }",
      400
    );
  }
  if (recipients.length > MAX_RECIPIENTS) {
    throw new BroadcastError(
      'bad_request',
      `A broadcast is capped at ${MAX_RECIPIENTS} recipients per request; split larger sends`,
      400
    );
  }

  const { rows: configRows } = await query<{
    id?: string;
    phone_number_id: string;
    waba_id?: string | null;
    access_token: string;
    is_active?: boolean;
    connection_state?: string | null;
    token_expires_at?: string | null;
    provider_key?: string | null;
    connection_method?: string | null;
  }>(
    `SELECT wc.id, wc.phone_number_id, wc.waba_id, wc.access_token,
            COALESCE(wc.is_active, true) AS is_active,
            COALESCE(wc.connection_state, 'connected') AS connection_state,
            wc.token_expires_at::text,
            COALESCE(to_jsonb(wc)->>'provider_key', 'meta_cloud') AS provider_key,
            COALESCE(to_jsonb(wc)->>'connection_method', 'manual') AS connection_method
     FROM public.whatsapp_config wc
     WHERE wc.account_id = $1
       AND COALESCE(wc.is_active, true) = true
       AND COALESCE(wc.connection_state, 'connected') IN ('connected', 'token_expiring')
       AND (wc.token_expires_at IS NULL OR wc.token_expires_at > now())
     ORDER BY wc.is_default DESC, wc.created_at ASC
     LIMIT 1`,
    [accountId]
  );
  const config = configRows[0];
  if (!config || !isConnectionEligibleForMessaging(config).eligible) {
    throw new BroadcastError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }
  const providerKey = (config.provider_key ?? 'meta_cloud') as ProviderKey;
  if (config.provider_key !== undefined) {
    const providerEnabled = await isProviderEnabledForWorkspace({
      accountId,
      userId: auditUserId,
      providerKey,
    });
    if (!providerEnabled) {
      throw new BroadcastError(
        'provider_disabled',
        `Messaging provider "${providerKey}" is currently disabled for this workspace.`,
        403
      );
    }
  }
  ensureProvidersRegistered();
  const adapter = requireProviderAdapter(providerKey);
  try {
    assertProviderCapability(adapter, 'supportsBroadcasts');
    assertProviderCapability(adapter, 'supportsCloudTemplates');
  } catch (err) {
    if (err instanceof ProviderCapabilityError) {
      throw new BroadcastError(err.code, err.message, err.status);
    }
    throw err;
  }
  const accessToken = decrypt(config.access_token);

  const resolvedTemplate = await resolveTemplateRow(
    accountId,
    templateName,
    params.templateLanguage
  );
  if (resolvedTemplate.malformed) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before broadcasting.',
      500
    );
  }
  const templateRow = resolvedTemplate.row;

  const resolved: { contactId: string; phone: string; params: string[] }[] = [];
  let rejected = 0;
  for (const r of recipients) {
    const to = typeof r.to === 'string' ? r.to : '';
    const sanitized = parseInternationalPhone(to);
    if (!sanitized) {
      rejected++;
      continue;
    }
    const { id } = await findOrCreateContact(accountId, auditUserId, {
      phone: to,
    });
    resolved.push({
      contactId: id,
      phone: sanitized,
      params: Array.isArray(r.params)
        ? r.params.filter((p): p is string => typeof p === 'string')
        : [],
    });
  }

  const seenContact = new Set<string>();
  const deduped = resolved.filter((r) => {
    if (seenContact.has(r.contactId)) return false;
    seenContact.add(r.contactId);
    return true;
  });

  if (deduped.length === 0) {
    throw new BroadcastError(
      'bad_request',
      'No recipients had a valid international phone number (leading + and country code, e.g. +14155550123)',
      400
    );
  }

  const { broadcastId, recipientRows } = await withTenantTransaction(
    { accountId, userId: auditUserId },
    async (client) => {
      const bcRes = await client.query<{ id: string }>(
        `INSERT INTO public.broadcasts (
           account_id, user_id, name, template_name, template_language,
           status, total_recipients
         ) VALUES ($1, $2, $3, $4, $5, 'sending', $6)
         RETURNING id`,
        [
          accountId,
          auditUserId,
          name || `API broadcast (${templateName})`,
          templateName,
          resolvedTemplate.language,
          deduped.length,
        ]
      );
      const bId = bcRes.rows[0].id;

      const created: Array<{ recipient_id: string; contact_id: string }> = [];
      for (const r of deduped) {
        const recRes = await client.query<{ id: string }>(
          `INSERT INTO public.broadcast_recipients (
             broadcast_id, contact_id, status, template_params
           ) VALUES ($1, $2, 'pending', $3::jsonb)
           RETURNING id`,
          [bId, r.contactId, JSON.stringify(r.params)]
        );
        created.push({
          recipient_id: recRes.rows[0].id,
          contact_id: r.contactId,
        });
      }

      return { broadcastId: bId, recipientRows: created };
    }
  ).catch((err) => {
    console.error('[broadcast-core] create broadcast error:', err);
    throw new BroadcastError('internal', 'Failed to create broadcast', 500);
  });

  const byContact = new Map(deduped.map((r) => [r.contactId, r]));
  const planned: PlannedRecipient[] = recipientRows.map((row) => {
    const r = byContact.get(row.contact_id)!;
    return {
      recipientRowId: row.recipient_id,
      phone: r.phone,
      params: r.params,
    };
  });

  return {
    broadcastId,
    templateName,
    templateLanguage: resolvedTemplate.language,
    phoneNumberId: config.phone_number_id,
    accessToken,
    templateRow,
    planned,
    rejected,
    duplicates: resolved.length - deduped.length,
  };
}

export async function deliverBroadcast(plan: BroadcastPlan): Promise<void> {
  ensureProvidersRegistered();
  const adapter = requireProviderAdapter('meta_cloud');
  const adapterCtx: MessagingConnectionContext = {
    accountId: '',
    whatsappConfigId: '',
    providerKey: 'meta_cloud',
    connectionMethod: 'manual' as UniversalConnectionMethod,
    phoneNumberId: plan.phoneNumberId,
    wabaId: null,
    accessToken: plan.accessToken,
    displayPhoneNumber: null,
    displayName: null,
  };

  for (const recipient of plan.planned) {
    const variants = phoneVariants(recipient.phone);
    let sentMessageId: string | null = null;
    let lastError: string | null = null;

    for (const variant of variants) {
      try {
        const result = await adapter.sendTemplate!(adapterCtx, {
          to: variant,
          templateName: plan.templateName,
          language: plan.templateLanguage,
          template: plan.templateRow ?? undefined,
          params: recipient.params,
        });
        sentMessageId = result.externalMessageId;
        lastError = null;
        break;
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Unknown error';
        lastError = message;
        if (!isRecipientNotAllowedError(message)) break;
      }
    }

    if (sentMessageId) {
      await query(
        `UPDATE public.broadcast_recipients
         SET status = 'sent',
             sent_at = now(),
             whatsapp_message_id = $2,
             error_message = NULL
         WHERE id = $1`,
        [recipient.recipientRowId, sentMessageId]
      );
    } else {
      await query(
        `UPDATE public.broadcast_recipients
         SET status = 'failed',
             error_message = $2
         WHERE id = $1`,
        [recipient.recipientRowId, lastError || 'Unknown error']
      );
    }
  }

  await finalizeBroadcastStatus(plan.broadcastId);
}

export async function finalizeBroadcastStatus(
  broadcastId: string
): Promise<void> {
  const { rows } = await query<{
    pending: string;
    sent: string;
    delivered: string;
    read: string;
    replied: string;
    failed: string;
    total: string;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'pending')::text AS pending,
       COUNT(*) FILTER (WHERE status IN ('sent', 'delivered', 'read', 'replied'))::text AS sent,
       COUNT(*) FILTER (WHERE status IN ('delivered', 'read', 'replied'))::text AS delivered,
       COUNT(*) FILTER (WHERE status IN ('read', 'replied'))::text AS read,
       COUNT(*) FILTER (WHERE status = 'replied')::text AS replied,
       COUNT(*) FILTER (WHERE status = 'failed')::text AS failed,
       COUNT(*)::text AS total
     FROM public.broadcast_recipients
     WHERE broadcast_id = $1`,
    [broadcastId]
  );

  const counts = rows[0];
  if (!counts) return;
  const pending = Number(counts.pending);
  const failed = Number(counts.failed);
  const total = Number(counts.total);

  if (pending > 0) {
    await query(
      `UPDATE public.broadcasts
       SET sent_count = $2,
           delivered_count = $3,
           read_count = $4,
           replied_count = $5,
           failed_count = $6,
           updated_at = now()
       WHERE id = $1`,
      [
        broadcastId,
        Number(counts.sent),
        Number(counts.delivered),
        Number(counts.read),
        Number(counts.replied),
        failed,
      ]
    );
    return;
  }

  await query(
    `UPDATE public.broadcasts
     SET status = $2,
         sent_count = $3,
         delivered_count = $4,
         read_count = $5,
         replied_count = $6,
         failed_count = $7,
         updated_at = now()
     WHERE id = $1`,
    [
      broadcastId,
      failed > 0 && failed === total ? 'failed' : 'sent',
      Number(counts.sent),
      Number(counts.delivered),
      Number(counts.read),
      Number(counts.replied),
      failed,
    ]
  );
}
