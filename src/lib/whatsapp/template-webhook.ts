import { query } from '@/lib/db/pool';
import {
  clearsRejectionReason,
  templateStatusFromWebhookEvent,
} from './template-status-normalize';

const TEMPLATE_WEBHOOK_FIELDS = new Set([
  'message_template_status_update',
  'message_template_quality_update',
  'message_template_components_update',
]);

export function isTemplateWebhookField(field: string): boolean {
  return TEMPLATE_WEBHOOK_FIELDS.has(field);
}

interface TemplateStatusUpdateValue {
  event?: string;
  message_template_id?: string | number;
  message_template_name?: string;
  message_template_language?: string;
  reason?: string;
}

interface TemplateQualityUpdateValue {
  message_template_id?: string | number;
  message_template_name?: string;
  message_template_language?: string;
  previous_quality_score?: string;
  new_quality_score?: string;
}

interface TemplateComponentsUpdateValue {
  message_template_id?: string | number;
  message_template_name?: string;
  message_template_language?: string;
}

export interface TemplateWebhookChange {
  field: string;
  value: unknown;
  wabaId?: string;
}

const STUB_BODY_TEXT = '';
const DEFAULT_TEMPLATE_LANGUAGE = 'en_US';
const PG_UNIQUE_VIOLATION = '23505';

export async function handleTemplateWebhookChange(
  change: TemplateWebhookChange
): Promise<void> {
  switch (change.field) {
    case 'message_template_status_update':
      await handleStatusUpdate(
        change.value as TemplateStatusUpdateValue,
        change.wabaId
      );
      return;
    case 'message_template_quality_update':
      await handleQualityUpdate(
        change.value as TemplateQualityUpdateValue,
        change.wabaId
      );
      return;
    case 'message_template_components_update':
      handleComponentsUpdate(change.value as TemplateComponentsUpdateValue);
      return;
  }
}

async function handleStatusUpdate(
  value: TemplateStatusUpdateValue,
  wabaId: string | undefined
): Promise<void> {
  const metaTemplateId =
    value.message_template_id !== undefined
      ? String(value.message_template_id)
      : null;
  if (!metaTemplateId || !value.event) {
    console.warn(
      '[template-webhook] status update missing message_template_id or event:',
      value
    );
    return;
  }

  const status = templateStatusFromWebhookEvent(value.event);
  if (!status) {
    console.info(
      `[template-webhook] event ${value.event} for meta_template_id ${metaTemplateId} is not a status change; status left as is`
    );
    return;
  }

  const rejectionReason =
    status === 'REJECTED'
      ? (value.reason ?? 'Rejected by Meta')
      : clearsRejectionReason(status)
        ? null
        : undefined;

  const runUpdate = async () => {
    if (rejectionReason !== undefined) {
      return query<{ id: string }>(
        `UPDATE public.message_templates
         SET status = $1, rejection_reason = $2, submission_error = NULL, updated_at = now()
         WHERE meta_template_id = $3
         RETURNING id`,
        [status, rejectionReason, metaTemplateId]
      );
    }
    return query<{ id: string }>(
      `UPDATE public.message_templates
       SET status = $1, updated_at = now()
       WHERE meta_template_id = $2
       RETURNING id`,
      [status, metaTemplateId]
    );
  };

  let rows: Array<{ id: string }>;
  try {
    const res = await runUpdate();
    rows = res.rows;
  } catch (error) {
    console.error(
      '[template-webhook] status update failed for meta_template_id',
      metaTemplateId,
      error instanceof Error ? error.message : error
    );
    return;
  }

  if (rows.length === 0) {
    await createStubForUnknownTemplate({
      kind: 'status update',
      metaTemplateId,
      name: value.message_template_name,
      language: value.message_template_language,
      wabaId,
      status,
      rejectionReason: rejectionReason ?? null,
      qualityScore: null,
      retryUpdate: runUpdate,
    });
    return;
  }
  if (rows.length > 1) {
    console.warn(
      `[template-webhook] status update matched ${rows.length} rows for meta_template_id ${metaTemplateId} — investigate.`
    );
  }
}

async function handleQualityUpdate(
  value: TemplateQualityUpdateValue,
  wabaId: string | undefined
): Promise<void> {
  const metaTemplateId =
    value.message_template_id !== undefined
      ? String(value.message_template_id)
      : null;
  if (!metaTemplateId) {
    console.warn(
      '[template-webhook] quality update missing message_template_id:',
      value
    );
    return;
  }

  const raw = value.new_quality_score;
  const score =
    raw && ['GREEN', 'YELLOW', 'RED'].includes(raw.toUpperCase())
      ? (raw.toUpperCase() as 'GREEN' | 'YELLOW' | 'RED')
      : null;

  const runUpdate = () =>
    query<{ id: string }>(
      `UPDATE public.message_templates
       SET quality_score = $1, updated_at = now()
       WHERE meta_template_id = $2
       RETURNING id`,
      [score, metaTemplateId]
    );

  let rows: Array<{ id: string }>;
  try {
    const res = await runUpdate();
    rows = res.rows;
  } catch (error) {
    console.error(
      '[template-webhook] quality update failed for meta_template_id',
      metaTemplateId,
      error instanceof Error ? error.message : error
    );
    return;
  }

  if (rows.length === 0) {
    await createStubForUnknownTemplate({
      kind: 'quality update',
      metaTemplateId,
      name: value.message_template_name,
      language: value.message_template_language,
      wabaId,
      status: null,
      rejectionReason: null,
      qualityScore: score,
      retryUpdate: runUpdate,
    });
  }
}

interface StubParams {
  kind: string;
  metaTemplateId: string;
  name: string | undefined;
  language: string | undefined;
  wabaId: string | undefined;
  status: string | null;
  rejectionReason: string | null;
  qualityScore: 'GREEN' | 'YELLOW' | 'RED' | null;
  retryUpdate: () => Promise<{ rows: Array<{ id: string }> }>;
}

async function createStubForUnknownTemplate(p: StubParams): Promise<void> {
  const { kind, metaTemplateId, name, wabaId } = p;
  const where = `meta_template_id ${metaTemplateId} (${name ?? 'unnamed'}), WABA ${wabaId ?? 'unknown'}`;

  if (!wabaId) {
    console.warn(
      `[template-webhook] ${kind} for unknown template ${where} — no WABA id on the webhook entry, cannot resolve the account; run "Sync from Meta".`
    );
    return;
  }
  if (!name) {
    console.warn(
      `[template-webhook] ${kind} for unknown template ${where} — event has no message_template_name, cannot create a stub row; run "Sync from Meta".`
    );
    return;
  }

  let configs: Array<{ account_id: string; user_id: string | null }>;
  try {
    const res = await query<{ account_id: string; user_id: string | null }>(
      `SELECT account_id, user_id FROM public.whatsapp_config WHERE waba_id = $1`,
      [wabaId]
    );
    configs = res.rows;
  } catch (configError) {
    console.error(
      `[template-webhook] ${kind} for unknown template ${where} — whatsapp_config lookup failed:`,
      configError instanceof Error ? configError.message : configError
    );
    return;
  }

  if (configs.length !== 1) {
    console.warn(
      `[template-webhook] ${kind} for unknown template ${where} — ${configs.length === 0 ? 'no' : configs.length} whatsapp_config rows match that WABA id; not creating a stub. Run "Sync from Meta" for the owning account.`
    );
    return;
  }

  const config = configs[0];
  try {
    await query(
      `INSERT INTO public.message_templates (
         account_id, user_id, meta_template_id, name, language, body_text,
         status, rejection_reason, quality_score
       ) VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 'DRAFT'), $8, $9)`,
      [
        config.account_id,
        config.user_id,
        metaTemplateId,
        name,
        p.language || DEFAULT_TEMPLATE_LANGUAGE,
        STUB_BODY_TEXT,
        p.status,
        p.rejectionReason,
        p.qualityScore,
      ]
    );
    console.info(
      `[template-webhook] ${kind} for unknown template ${where} — created stub row for account ${config.account_id}; run "Sync from Meta" to backfill components.`
    );
    return;
  } catch (insertError) {
    if ((insertError as { code?: string })?.code !== PG_UNIQUE_VIOLATION) {
      console.error(
        `[template-webhook] ${kind} for unknown template ${where} — stub insert failed:`,
        insertError instanceof Error ? insertError.message : insertError
      );
      return;
    }
  }

  try {
    const { rows } = await p.retryUpdate();
    if (rows.length === 0) {
      console.warn(
        `[template-webhook] ${kind} for unknown template ${where} — a local row with the same name/language exists but is not linked to this meta_template_id; run "Sync from Meta" to link it.`
      );
    }
  } catch (error) {
    console.error(
      `[template-webhook] ${kind} for unknown template ${where} — retry after unique violation failed:`,
      error instanceof Error ? error.message : error
    );
  }
}

function handleComponentsUpdate(value: TemplateComponentsUpdateValue): void {
  console.info(
    '[template-webhook] components updated by Meta for template',
    value.message_template_id,
    value.message_template_name,
    '— run "Sync from Meta" in Settings to pull the new components.'
  );
}
