import { requireApiKey } from '@/lib/auth/api-context';
import { query } from '@/lib/db/pool';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { ok, okList, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { encrypt } from '@/lib/whatsapp/encryption';
import { normalizeEvents } from '@/lib/webhooks/events';
import {
  WEBHOOK_PUBLIC_COLUMNS,
  serializeWebhookEndpoint,
  generateWebhookSecret,
  checkWebhookUrl,
} from '@/lib/webhooks/endpoints';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'webhooks:manage');
    return await runWithTenantScopeSafe({ accountId: ctx.accountId }, async () => {
      let data: Array<Record<string, unknown>>;
      try {
        const res = await query<Record<string, unknown>>(
          `SELECT ${WEBHOOK_PUBLIC_COLUMNS}
           FROM public.webhook_endpoints
           WHERE account_id = $1
           ORDER BY created_at DESC`,
          [ctx.accountId]
        );
        data = res.rows;
      } catch (error) {
        console.error('[api/v1/webhooks] list error:', error);
        return fail('internal', 'Failed to list webhooks', 500);
      }

      return okList(
        data.map((r) => serializeWebhookEndpoint(r)),
        null
      );
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'webhooks:manage');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const urlCheck = checkWebhookUrl(body.url);
    if (!urlCheck.ok) {
      return fail('bad_request', urlCheck.message, 400);
    }
    const url = urlCheck.url;

    const events = normalizeEvents(body.events);
    if (!events) {
      return fail(
        'bad_request',
        "'events' must be a non-empty array of known event names",
        400
      );
    }

    const secret = generateWebhookSecret();

    let created: Record<string, unknown> | undefined;
    try {
      const res = await query<Record<string, unknown>>(
        `INSERT INTO public.webhook_endpoints (
           account_id, created_by, url, secret, events
         ) VALUES ($1, $2, $3, $4, $5::text[])
         RETURNING ${WEBHOOK_PUBLIC_COLUMNS}`,
        [ctx.accountId, ctx.createdBy, url, encrypt(secret), events]
      );
      created = res.rows[0];
    } catch (error) {
      console.error('[api/v1/webhooks] create error:', error);
      return fail('internal', 'Failed to create webhook', 500);
    }

    if (!created) {
      return fail('internal', 'Failed to create webhook', 500);
    }

    return ok(
      {
        ...serializeWebhookEndpoint(created),
        secret,
      },
      201
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
