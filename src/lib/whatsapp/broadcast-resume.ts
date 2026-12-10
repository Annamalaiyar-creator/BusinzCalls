import { query } from '@/lib/db/pool';
import { runWithTenantContext } from '@/lib/db/tenant-query';
import {
  BroadcastError,
  type BroadcastPlan,
} from '@/lib/whatsapp/broadcast-core';
import { DELIVERY_LOCK_STALE_MS } from '@/lib/whatsapp/broadcast-delivery-lease';
import { decrypt } from '@/lib/whatsapp/encryption';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { sanitizePhoneForMeta, isValidE164 } from '@/lib/whatsapp/phone-utils';

export type ResumeScope = 'pending' | 'failed' | 'all';

export const RESUME_SCOPES: readonly ResumeScope[] = [
  'pending',
  'failed',
  'all',
];

export const RESUME_MAX_PER_REQUEST = 1000;
export const RESUME_MAX_SCAN_PAGES = 25;

function scopeStatuses(scope: ResumeScope): string[] {
  if (scope === 'pending') return ['pending'];
  if (scope === 'failed') return ['failed'];
  return ['pending', 'failed'];
}

export async function claimBroadcastDelivery(
  accountId: string,
  broadcastId: string,
  now: Date = new Date()
): Promise<boolean> {
  const staleCutoff = new Date(
    now.getTime() - DELIVERY_LOCK_STALE_MS
  ).toISOString();

  try {
    const res = await query<{ id: string }>(
      `UPDATE public.broadcasts
       SET delivery_locked_at = $3,
           delivery_lease_until = NULL
       WHERE id = $1
         AND account_id = $2
         AND (delivery_locked_at IS NULL OR delivery_locked_at < $4)
         AND (delivery_lease_until IS NULL OR delivery_lease_until < $3)
       RETURNING id`,
      [broadcastId, accountId, now.toISOString(), staleCutoff]
    );
    return res.rows.length > 0;
  } catch (error) {
    console.error(
      '[broadcast-resume] claim failed:',
      error instanceof Error ? error.message : error
    );
    return false;
  }
}

export async function releaseBroadcastDelivery(
  broadcastId: string
): Promise<void> {
  try {
    await query(
      `UPDATE public.broadcasts SET delivery_locked_at = NULL WHERE id = $1`,
      [broadcastId]
    );
  } catch (error) {
    console.error(
      '[broadcast-resume] release failed:',
      error instanceof Error ? error.message : error
    );
  }
}

export interface ResumePlan {
  plan: BroadcastPlan;
  remaining: number;
  unsendable: number;
}

interface RecipientRow {
  id: string;
  template_params: unknown;
  phone: string | null;
}

export async function planBroadcastResume(
  accountId: string,
  broadcastId: string,
  scope: ResumeScope
): Promise<ResumePlan> {
  const { rows: bcRows } = await query<{
    id: string;
    template_name: string;
    template_language: string;
  }>(
    `SELECT id, template_name, template_language
     FROM public.broadcasts
     WHERE id = $1 AND account_id = $2
     LIMIT 1`,
    [broadcastId, accountId]
  );

  const broadcast = bcRows[0];
  if (!broadcast) {
    throw new BroadcastError('not_found', 'Broadcast not found', 404);
  }

  const statuses = scopeStatuses(scope);
  let rows: RecipientRow[];
  let totalInScope: number;
  try {
    const [dataRes, countRes] = await runWithTenantContext(accountId, (q) =>
      Promise.all([
        q<RecipientRow>(
          `SELECT br.id, br.template_params, c.phone
           FROM public.broadcast_recipients br
           LEFT JOIN public.contacts c ON c.id = br.contact_id
           WHERE br.broadcast_id = $1 AND br.status = ANY($2::text[])
           ORDER BY br.created_at ASC, br.id ASC
           LIMIT $3`,
          [broadcastId, statuses, RESUME_MAX_PER_REQUEST * 2]
        ),
        q<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM public.broadcast_recipients
           WHERE broadcast_id = $1 AND status = ANY($2::text[])`,
          [broadcastId, statuses]
        ),
      ])
    );
    rows = dataRes.rows;
    totalInScope = Number(countRes.rows[0]?.cnt ?? rows.length);
  } catch (recError) {
    console.error('[broadcast-resume] recipient load failed:', recError);
    throw new BroadcastError('internal', 'Failed to load recipients', 500);
  }

  const sendable: RecipientRow[] = [];
  const unsendable: string[] = [];

  for (const row of rows) {
    const sanitized = sanitizePhoneForMeta(row.phone ?? '');
    if (isValidE164(sanitized)) sendable.push(row);
    else unsendable.push(row.id);
  }

  if (unsendable.length > 0) {
    await runWithTenantContext(accountId, (q) =>
      q(
        `UPDATE public.broadcast_recipients
         SET status = 'failed',
             error_message = 'No valid phone number on contact'
         WHERE id = ANY($1::uuid[])`,
        [unsendable]
      )
    );
  }

  const slice = sendable.slice(0, RESUME_MAX_PER_REQUEST);
  const unloaded = Math.max(0, totalInScope - rows.length);
  const remaining = sendable.length - slice.length + unloaded;

  if (slice.length === 0 && remaining === 0) {
    throw new BroadcastError(
      'nothing_to_resume',
      scope === 'failed'
        ? 'This broadcast has no failed recipients to retry'
        : 'This broadcast has no recipients left to send',
      400
    );
  }

  const { rows: configRows } = await query<{
    phone_number_id: string;
    access_token: string;
  }>(
    `SELECT phone_number_id, access_token
     FROM public.whatsapp_config
     WHERE account_id = $1
     ORDER BY is_default DESC, created_at ASC
     LIMIT 1`,
    [accountId]
  );
  const config = configRows[0];
  if (!config) {
    throw new BroadcastError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }

  const resolvedTemplate = await resolveTemplateRow(
    accountId,
    broadcast.template_name,
    broadcast.template_language
  );
  if (resolvedTemplate.malformed) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before resuming.',
      500
    );
  }

  const plan: BroadcastPlan = {
    broadcastId,
    templateName: broadcast.template_name,
    templateLanguage: resolvedTemplate.language,
    phoneNumberId: config.phone_number_id,
    accessToken: decrypt(config.access_token),
    templateRow: resolvedTemplate.row,
    planned: slice.map((row) => ({
      recipientRowId: row.id,
      phone: sanitizePhoneForMeta(row.phone ?? ''),
      params: Array.isArray(row.template_params)
        ? row.template_params.filter((p): p is string => typeof p === 'string')
        : [],
    })),
    rejected: 0,
  };

  return { plan, remaining, unsendable: unsendable.length };
}

export async function markBroadcastSending(broadcastId: string): Promise<void> {
  await query(
    `UPDATE public.broadcasts
     SET status = 'sending', updated_at = now()
     WHERE id = $1`,
    [broadcastId]
  );
}
