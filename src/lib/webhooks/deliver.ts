import { randomUUID } from 'node:crypto';

import { query } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import { buildSignatureHeader } from '@/lib/webhooks/sign';
import { isDeliverableUrl } from '@/lib/webhooks/ssrf';
import type { WebhookEvent } from '@/lib/webhooks/events';

export const DELIVERY_TIMEOUT_MS = 5000;
export const MAX_CONSECUTIVE_FAILURES = 15;

interface EndpointRow {
  id: string;
  url: string;
  secret: string;
}

export async function dispatchWebhookEvent(
  accountId: string,
  event: WebhookEvent,
  data: unknown
): Promise<void> {
  try {
    const { rows } = await query<EndpointRow>(
      `SELECT id, url, secret
       FROM public.webhook_endpoints
       WHERE account_id = $1 AND is_active = true AND $2 = ANY(events)`,
      [accountId, event]
    );

    if (rows.length === 0) return;

    const payload = JSON.stringify({
      id: randomUUID(),
      event,
      occurred_at: new Date().toISOString(),
      account_id: accountId,
      data,
    });
    const tsSeconds = Math.floor(Date.now() / 1000);

    await Promise.allSettled(
      rows.map((row) => deliverOne(row, event, payload, tsSeconds))
    );
  } catch (err) {
    console.error('[webhooks] dispatch failed:', err);
  }
}

async function deliverOne(
  row: EndpointRow,
  event: WebhookEvent,
  payload: string,
  tsSeconds: number
): Promise<void> {
  if (!(await isDeliverableUrl(row.url))) {
    console.warn('[webhooks] refusing non-public delivery target for', row.id);
    await recordFailure(row);
    return;
  }

  let secret: string;
  try {
    secret = decrypt(row.secret);
  } catch (err) {
    console.error('[webhooks] secret decrypt failed for', row.id, err);
    await recordFailure(row);
    return;
  }

  try {
    const res = await fetch(row.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Wacrm-Event': event,
        'X-Wacrm-Webhook-Id': row.id,
        'X-Wacrm-Signature': buildSignatureHeader(payload, secret, tsSeconds),
      },
      body: payload,
      redirect: 'manual',
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`endpoint responded ${res.status}`);

    await query(
      `UPDATE public.webhook_endpoints
       SET failure_count = 0, last_delivery_at = now()
       WHERE id = $1`,
      [row.id]
    );
  } catch (err) {
    console.warn(
      `[webhooks] delivery to ${row.id} failed:`,
      err instanceof Error ? err.message : err
    );
    await recordFailure(row);
  }
}

async function recordFailure(row: EndpointRow): Promise<void> {
  try {
    await query(
      `UPDATE public.webhook_endpoints
       SET failure_count = failure_count + 1,
           is_active = CASE
             WHEN failure_count + 1 >= $2 THEN false
             ELSE is_active
           END
       WHERE id = $1`,
      [row.id, MAX_CONSECUTIVE_FAILURES]
    );
  } catch (error) {
    console.error('[webhooks] recordFailure failed for', row.id, error);
  }
}
