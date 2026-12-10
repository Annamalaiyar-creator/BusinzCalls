import { requireApiKey } from '@/lib/auth/api-context';
import { runWithTenantContext } from '@/lib/db/tenant-query';
import { okList, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { parseListParams, buildPage, isUuid } from '@/lib/api/v1/pagination';
import { normalizeConversation } from '@/lib/inbox/conversations';
import { serializeConversation } from '@/lib/api/v1/conversations';
import type { Conversation } from '@/types';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'conversations:read');
    const { limit, cursor } = parseListParams(request);
    const url = new URL(request.url);
    const status = url.searchParams.get('status');
    const contactId = url.searchParams.get('contact_id');
    if (contactId && !isUuid(contactId)) {
      return fail(
        'bad_request',
        "'contact_id' must be a contact id (UUID)",
        400
      );
    }

    const conditions = ['cv.account_id = $1'];
    const params: unknown[] = [ctx.accountId];

    if (status) {
      params.push(status);
      conditions.push(`cv.status = $${params.length}`);
    }
    if (contactId) {
      params.push(contactId);
      conditions.push(`cv.contact_id = $${params.length}`);
    }
    if (cursor) {
      params.push(cursor.createdAt, cursor.id);
      const tsIdx = params.length - 1;
      const idIdx = params.length;
      conditions.push(
        `(cv.created_at < $${tsIdx}::timestamptz OR (cv.created_at = $${tsIdx}::timestamptz AND cv.id < $${idIdx}::uuid))`
      );
    }

    params.push(limit + 1);
    const limitIdx = params.length;

    let rows: Array<{ created_at: string; id: string } & Record<string, unknown>>;
    try {
      const res = await runWithTenantContext(ctx.accountId, (q) =>
        q<{ created_at: string; id: string } & Record<string, unknown>>(
          `SELECT cv.*,
                  cv.created_at::text AS created_at,
                  cv.updated_at::text AS updated_at,
                  json_build_object(
                    'id', ct.id, 'phone', ct.phone, 'name', ct.name,
                    'email', ct.email, 'company', ct.company, 'avatar_url', ct.avatar_url,
                    'contact_tags', COALESCE(
                      (SELECT json_agg(json_build_object('tags', json_build_object('id', t.id, 'name', t.name, 'color', t.color)))
                       FROM public.contact_tags ctg
                       INNER JOIN public.tags t ON t.id = ctg.tag_id
                       WHERE ctg.contact_id = ct.id),
                      '[]'::json
                    )
                  ) AS contact
           FROM public.conversations cv
           LEFT JOIN public.contacts ct ON ct.id = cv.contact_id
           WHERE ${conditions.join(' AND ')}
           ORDER BY cv.created_at DESC, cv.id DESC
           LIMIT $${limitIdx}`,
          params
        )
      );
      rows = res.rows;
    } catch (error) {
      console.error('[api/v1/conversations] list error:', error);
      return fail('internal', 'Failed to list conversations', 500);
    }

    const { items, nextCursor } = buildPage(rows, limit);
    return okList(
      items.map((r) =>
        serializeConversation(normalizeConversation(r as unknown as Conversation))
      ),
      nextCursor
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
