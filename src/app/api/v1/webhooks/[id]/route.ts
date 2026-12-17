import { withApiKey } from '@/lib/auth/api-context';
import { query } from '@/lib/db/pool';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { isUuid } from '@/lib/api/v1/pagination';
import { normalizeEvents } from '@/lib/webhooks/events';
import {
  WEBHOOK_PUBLIC_COLUMNS,
  serializeWebhookEndpoint,
  checkWebhookUrl,
} from '@/lib/webhooks/endpoints';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    return await withApiKey(request, 'webhooks:manage', async (ctx) => {
      const { id } = await params;
      if (!isUuid(id)) return fail('not_found', 'Webhook not found', 404);

      let data: Record<string, unknown> | undefined;
      try {
        const res = await query<Record<string, unknown>>(
          `SELECT ${WEBHOOK_PUBLIC_COLUMNS}
           FROM public.webhook_endpoints
           WHERE id = $1 AND account_id = $2
           LIMIT 1`,
          [id, ctx.accountId]
        );
        data = res.rows[0];
      } catch (error) {
        console.error('[api/v1/webhooks] read error:', error);
        return fail('internal', 'Failed to read webhook', 500);
      }
      if (!data) return fail('not_found', 'Webhook not found', 404);

      return ok(serializeWebhookEndpoint(data));
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    return await withApiKey(request, 'webhooks:manage', async (ctx) => {
      const { id } = await params;
      if (!isUuid(id)) return fail('not_found', 'Webhook not found', 404);

      const body = (await request.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (!body || typeof body !== 'object') {
        return fail('bad_request', 'Request body must be a JSON object', 400);
      }

      const setClauses: string[] = [];
      const values: unknown[] = [];

      if ('url' in body) {
        const urlCheck = checkWebhookUrl(body.url);
        if (!urlCheck.ok) {
          return fail('bad_request', urlCheck.message, 400);
        }
        values.push(urlCheck.url);
        setClauses.push(`url = $${values.length}`);
      }

      if ('events' in body) {
        const events = normalizeEvents(body.events);
        if (!events) {
          return fail(
            'bad_request',
            "'events' must be a non-empty array of known event names",
            400
          );
        }
        values.push(events);
        setClauses.push(`events = $${values.length}::text[]`);
      }

      if ('is_active' in body) {
        if (typeof body.is_active !== 'boolean') {
          return fail('bad_request', "'is_active' must be a boolean", 400);
        }
        values.push(body.is_active);
        setClauses.push(`is_active = $${values.length}`);
        if (body.is_active === true) {
          setClauses.push('failure_count = 0');
        }
      }

      if (setClauses.length === 0) {
        return fail('bad_request', 'No updatable fields provided', 400);
      }

      values.push(id, ctx.accountId);
      const idIdx = values.length - 1;
      const acctIdx = values.length;

      let data: Record<string, unknown> | undefined;
      try {
        const res = await query<Record<string, unknown>>(
          `UPDATE public.webhook_endpoints
           SET ${setClauses.join(', ')}
           WHERE id = $${idIdx} AND account_id = $${acctIdx}
           RETURNING ${WEBHOOK_PUBLIC_COLUMNS}`,
          values
        );
        data = res.rows[0];
      } catch (error) {
        console.error('[api/v1/webhooks] update error:', error);
        return fail('internal', 'Failed to update webhook', 500);
      }
      if (!data) return fail('not_found', 'Webhook not found', 404);

      return ok(serializeWebhookEndpoint(data));
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    return await withApiKey(request, 'webhooks:manage', async (ctx) => {
      const { id } = await params;
      if (!isUuid(id)) return fail('not_found', 'Webhook not found', 404);

      let data: { id: string } | undefined;
      try {
        const res = await query<{ id: string }>(
          `DELETE FROM public.webhook_endpoints
           WHERE id = $1 AND account_id = $2
           RETURNING id`,
          [id, ctx.accountId]
        );
        data = res.rows[0];
      } catch (error) {
        console.error('[api/v1/webhooks] delete error:', error);
        return fail('internal', 'Failed to delete webhook', 500);
      }
      if (!data) return fail('not_found', 'Webhook not found', 404);

      return ok({ id: data.id, deleted: true });
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
