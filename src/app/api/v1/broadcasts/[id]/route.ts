import { withApiKey } from '@/lib/auth/api-context';
import { query } from '@/lib/db/pool';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { isUuid } from '@/lib/api/v1/pagination';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    return await withApiKey(request, 'broadcasts:send', async (ctx) => {
      const { id } = await params;
      if (!isUuid(id)) return fail('not_found', 'Broadcast not found', 404);

      let data: Record<string, unknown> | undefined;
      try {
        const res = await query<Record<string, unknown>>(
          `SELECT id, name, template_name, template_language, status,
                  total_recipients, sent_count, delivered_count, read_count,
                  replied_count, failed_count, created_at, updated_at
           FROM public.broadcasts
           WHERE id = $1 AND account_id = $2
           LIMIT 1`,
          [id, ctx.accountId]
        );
        data = res.rows[0];
      } catch (error) {
        console.error('[api/v1/broadcasts] read error:', error);
        return fail('internal', 'Failed to read broadcast', 500);
      }
      if (!data) return fail('not_found', 'Broadcast not found', 404);

      return ok(data);
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
