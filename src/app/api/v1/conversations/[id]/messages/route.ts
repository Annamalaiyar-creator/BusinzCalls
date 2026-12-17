import { withApiKey } from '@/lib/auth/api-context';
import { query } from '@/lib/db/pool';
import { okList, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { parseListParams, buildPage, isUuid } from '@/lib/api/v1/pagination';
import { serializeMessage } from '@/lib/api/v1/conversations';
import type { Message } from '@/types';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    return await withApiKey(request, 'messages:read', async (ctx) => {
      const { id } = await params;
      if (!isUuid(id)) return fail('not_found', 'Conversation not found', 404);
      const { limit, cursor } = parseListParams(request);

      const { rows: convRows } = await query<{ id: string }>(
        `SELECT id FROM public.conversations WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [id, ctx.accountId]
      );
      if (convRows.length === 0)
        return fail('not_found', 'Conversation not found', 404);

      const conditions = ['conversation_id = $1'];
      const sqlParams: unknown[] = [id];

      if (cursor) {
        sqlParams.push(cursor.createdAt, cursor.id);
        const tsIdx = sqlParams.length - 1;
        const idIdx = sqlParams.length;
        conditions.push(
          `(created_at < $${tsIdx}::timestamptz OR (created_at = $${tsIdx}::timestamptz AND id < $${idIdx}::uuid))`
        );
      }

      sqlParams.push(limit + 1);
      const limitIdx = sqlParams.length;

      let rows: Array<{ created_at: string; id: string } & Record<string, unknown>>;
      try {
        const res = await query<{ created_at: string; id: string } & Record<string, unknown>>(
          `SELECT *, created_at::text AS created_at
           FROM public.messages
           WHERE ${conditions.join(' AND ')}
           ORDER BY created_at DESC, id DESC
           LIMIT $${limitIdx}`,
          sqlParams
        );
        rows = res.rows;
      } catch (error) {
        console.error('[api/v1/messages] list error:', error);
        return fail('internal', 'Failed to list messages', 500);
      }

      const { items, nextCursor } = buildPage(rows, limit);
      return okList(
        items.map((m) => serializeMessage(m as unknown as Message)),
        nextCursor
      );
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
