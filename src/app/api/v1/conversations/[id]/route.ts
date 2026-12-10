import { requireApiKey } from '@/lib/auth/api-context';
import { withTenantTransaction } from '@/lib/db/pool';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { isUuid } from '@/lib/api/v1/pagination';
import { normalizeConversation } from '@/lib/inbox/conversations';
import { serializeConversation } from '@/lib/api/v1/conversations';
import type { Conversation } from '@/types';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'conversations:read');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Conversation not found', 404);

    let data: Record<string, unknown> | undefined;
    try {
      const res = await withTenantTransaction(
        { accountId: ctx.accountId },
        (client) =>
          client.query<Record<string, unknown>>(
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
             WHERE cv.id = $1 AND cv.account_id = $2
             LIMIT 1`,
            [id, ctx.accountId]
          )
      );
      data = res.rows[0];
    } catch (error) {
      console.error('[api/v1/conversations] read error:', error);
      return fail('internal', 'Failed to read conversation', 500);
    }
    if (!data) return fail('not_found', 'Conversation not found', 404);

    return ok(
      serializeConversation(normalizeConversation(data as unknown as Conversation))
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
