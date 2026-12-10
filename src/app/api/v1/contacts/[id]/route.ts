import { requireApiKey } from '@/lib/auth/api-context';
import { query } from '@/lib/db/pool';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  getContactById,
  setContactTags,
  resolveAuditUserId,
  ContactError,
} from '@/lib/api/v1/contacts';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'contacts:read');
    return await runWithTenantScopeSafe({ accountId: ctx.accountId }, async () => {
      const { id } = await params;
      const contact = await getContactById(ctx.accountId, id);
      if (!contact) return fail('not_found', 'Contact not found', 404);
      return ok(contact);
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
    const ctx = await requireApiKey(request, 'contacts:write');
    const { id } = await params;

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const existing = await getContactById(ctx.accountId, id);
    if (!existing) return fail('not_found', 'Contact not found', 404);

    const setClauses = ['updated_at = now()'];
    const values: unknown[] = [];

    for (const field of ['name', 'email', 'company'] as const) {
      if (!(field in body)) continue;
      const value = body[field];
      if (value === null || typeof value === 'string') {
        values.push(value);
        setClauses.push(`${field} = $${values.length}`);
      } else {
        return fail('bad_request', `'${field}' must be a string or null`, 400);
      }
    }

    if (values.length > 0) {
      values.push(id, ctx.accountId);
      try {
        await query(
          `UPDATE public.contacts
           SET ${setClauses.join(', ')}
           WHERE id = $${values.length - 1} AND account_id = $${values.length}`,
          values
        );
      } catch (error) {
        console.error('[api/v1/contacts] update error:', error);
        return fail('internal', 'Failed to update contact', 500);
      }
    }

    if (Array.isArray(body.tags)) {
      const auditUserId = await resolveAuditUserId(ctx.accountId);
      await setContactTags(
        ctx.accountId,
        auditUserId,
        id,
        body.tags.filter((t): t is string => typeof t === 'string')
      );
    }

    const contact = await getContactById(ctx.accountId, id);
    return ok(contact);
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
