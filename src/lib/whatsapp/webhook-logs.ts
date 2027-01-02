import { query } from '@/lib/db/pool';

const META_TEST_PHONE_IDS = new Set(['123456123', '123456789', '0']);

export type WebhookLogStatus =
  | 'processed'
  | 'ignored_unmatched'
  | 'ignored_disabled'
  | 'dry_run'
  | 'unhandled_field'
  | 'error';

export type WebhookEventType =
  | 'message'
  | 'status'
  | 'call'
  | 'template'
  | 'unknown';

/**
 * Detect known Meta App Dashboard sample/test placeholder phone_number_ids.
 */
export function isMetaTestPhoneNumberId(
  phoneNumberId: string | undefined | null
): boolean {
  if (!phoneNumberId) return false;
  const trimmed = phoneNumberId.trim();
  return (
    META_TEST_PHONE_IDS.has(trimmed) || trimmed.toLowerCase().startsWith('test')
  );
}

/**
 * Build a strictly sanitized summary of a webhook change payload.
 * Never includes message bodies, contact names, phone numbers, SDP,
 * or credentials — only structural counts, types, and field names.
 */
export function sanitizeWebhookSummary(
  field: string,
  value: unknown
): Record<string, unknown> {
  const v =
    value && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : {};
  const metadata =
    v.metadata && typeof v.metadata === 'object'
      ? (v.metadata as Record<string, unknown>)
      : null;

  const messages = Array.isArray(v.messages) ? v.messages : [];
  const statuses = Array.isArray(v.statuses) ? v.statuses : [];
  const calls = Array.isArray(v.calls) ? v.calls : [];

  return {
    field,
    ...(typeof metadata?.phone_number_id === 'string'
      ? { phone_number_id: metadata.phone_number_id }
      : {}),
    ...(messages.length > 0
      ? {
          message_count: messages.length,
          message_types: messages
            .map((m) =>
              m && typeof m === 'object'
                ? (m as Record<string, unknown>).type
                : undefined
            )
            .filter((t): t is string => typeof t === 'string')
            .slice(0, 10),
        }
      : {}),
    ...(statuses.length > 0
      ? {
          status_count: statuses.length,
          statuses: statuses
            .map((s) =>
              s && typeof s === 'object'
                ? (s as Record<string, unknown>).status
                : undefined
            )
            .filter((s): s is string => typeof s === 'string')
            .slice(0, 10),
        }
      : {}),
    ...(calls.length > 0
      ? {
          call_count: calls.length,
          call_events: calls
            .map((c) =>
              c && typeof c === 'object'
                ? (c as Record<string, unknown>).event
                : undefined
            )
            .filter((e): e is string => typeof e === 'string')
            .slice(0, 10),
        }
      : {}),
    keys: Object.keys(v).slice(0, 20),
  };
}

export interface WebhookLogInsert {
  accountId: string | null;
  phoneNumberId?: string | null;
  field: string;
  apiVersion?: string | null;
  eventType: WebhookEventType;
  isTest: boolean;
  isDryRun: boolean;
  status: WebhookLogStatus;
  summary: Record<string, unknown>;
}

/**
 * Best-effort insert into `whatsapp_webhook_logs`. Never throws so
 * logging failures cannot disrupt Meta webhook acknowledgements.
 */
export async function recordWebhookLog(
  entry: WebhookLogInsert
): Promise<void> {
  try {
    await query(
      `INSERT INTO public.whatsapp_webhook_logs (
         account_id, phone_number_id, field, api_version,
         event_type, is_test, is_dry_run, status, summary
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
      [
        entry.accountId ?? null,
        entry.phoneNumberId ?? null,
        entry.field,
        entry.apiVersion ?? null,
        entry.eventType,
        entry.isTest,
        entry.isDryRun,
        entry.status,
        JSON.stringify(entry.summary ?? {}),
      ]
    );
  } catch (err) {
    // Non-fatal: logging must never disrupt webhook handling or tests.
    console.warn(
      '[webhook-logs] insert failed:',
      err instanceof Error ? err.message : String(err)
    );
  }
}
