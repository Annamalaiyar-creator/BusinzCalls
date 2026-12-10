import { requireApiKey } from '@/lib/auth/api-context';
import { runWithTenantContext } from '@/lib/db/tenant-query';
import { ok, okList, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  parseListParams,
  buildPage,
  isUuid,
} from '@/lib/api/v1/pagination';
import {
  serializeContact,
  findOrCreateContact,
  setContactTags,
  addContactTags,
  getContactById,
  resolveAuditUserId,
  ContactError,
} from '@/lib/api/v1/contacts';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'contacts:read');
    const { limit, cursor } = parseListParams(request);
    const url = new URL(request.url);
    const search = (url.searchParams.get('search') ?? '').trim();
    const tag = url.searchParams.get('tag');
    if (tag && !isUuid(tag)) {
      return fail('bad_request', "'tag' must be a tag id (UUID)", 400);
    }

    const conditions = ['c.account_id = $1'];
    const params: unknown[] = [ctx.accountId];

    if (search) {
      params.push(`%${search}%`);
      const idx = params.length;
      conditions.push(`(c.name ILIKE $${idx} OR c.phone ILIKE $${idx})`);
    }

    if (tag) {
      params.push(tag);
      const idx = params.length;
      conditions.push(
        `EXISTS (SELECT 1 FROM public.contact_tags tf WHERE tf.contact_id = c.id AND tf.tag_id = $${idx})`
      );
    }

    if (cursor) {
      params.push(cursor.createdAt, cursor.id);
      const tsIdx = params.length - 1;
      const idIdx = params.length;
      conditions.push(
        `(c.created_at < $${tsIdx}::timestamptz OR (c.created_at = $${tsIdx}::timestamptz AND c.id < $${idIdx}::uuid))`
      );
    }

    params.push(limit + 1);
    const limitIdx = params.length;

    let rows: Array<{ created_at: string; id: string } & Record<string, unknown>>;
    try {
      const res = await runWithTenantContext(ctx.accountId, (q) =>
        q<{ created_at: string; id: string } & Record<string, unknown>>(
          `SELECT c.*,
                  c.created_at::text AS created_at,
                  c.updated_at::text AS updated_at,
                  COALESCE(
                    json_agg(json_build_object('id', t.id, 'name', t.name, 'color', t.color))
                    FILTER (WHERE t.id IS NOT NULL),
                    '[]'::json
                  ) AS tags
           FROM public.contacts c
           LEFT JOIN public.contact_tags ct ON ct.contact_id = c.id
           LEFT JOIN public.tags t ON t.id = ct.tag_id
           WHERE ${conditions.join(' AND ')}
           GROUP BY c.id
           ORDER BY c.created_at DESC, c.id DESC
           LIMIT $${limitIdx}`,
          params
        )
      );
      rows = res.rows;
    } catch (error) {
      console.error('[api/v1/contacts] list error:', error);
      return fail('internal', 'Failed to list contacts', 500);
    }

    const { items, nextCursor } = buildPage(rows, limit);
    return okList(
      items.map((r) => serializeContact(r)),
      nextCursor
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'contacts:write');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
    if (!phone) {
      return fail('bad_request', "'phone' is required", 400);
    }

    const auditUserId = await resolveAuditUserId(ctx.accountId);

    const { id, created } = await findOrCreateContact(
      ctx.accountId,
      auditUserId,
      {
        phone,
        name: typeof body.name === 'string' ? body.name : undefined,
        email: typeof body.email === 'string' ? body.email : undefined,
        company: typeof body.company === 'string' ? body.company : undefined,
      }
    );

    if (Array.isArray(body.tags)) {
      const applyTags = created ? setContactTags : addContactTags;
      await applyTags(
        ctx.accountId,
        auditUserId,
        id,
        body.tags.filter((t): t is string => typeof t === 'string')
      );
    }

    const contact = await getContactById(ctx.accountId, id);
    return ok(contact, created ? 201 : 200);
  } catch (err) {
    if (err instanceof ContactError) {
      return fail(
        err.status === 400 ? 'bad_request' : 'internal',
        err.message,
        err.status
      );
    }
    return toApiErrorResponse(err);
  }
}
