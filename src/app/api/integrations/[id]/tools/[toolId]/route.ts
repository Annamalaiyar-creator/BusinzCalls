import { NextResponse } from 'next/server';
import { ForbiddenError, requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenantTransaction } from '@/lib/db/pool';
import { assertCompanyOperationalWrite } from '@/lib/entitlements/service';

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string; toolId: string }> }
) {
  try {
    const { accountId, userId, role } = await requireRole('admin');
    await assertCompanyOperationalWrite(accountId);
    const { id, toolId } = await params;
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const updated = await withTenantTransaction({ accountId, userId }, async (client) => {
      const { rows: existingRows } = await client.query<{
        id: string;
        risk_level: string;
        is_approved: boolean;
      }>(
        `SELECT id, risk_level, is_approved
         FROM public.integration_tools
         WHERE id = $1 AND integration_id = $2 AND account_id = $3
         LIMIT 1`,
        [toolId, id, accountId]
      );
      const existing = existingRows[0];
      if (!existing) return null;

      // Only workspace owner should explicitly approve non-read-only tools or mutate risk/method on approved tools
      const nextRiskLevel =
        ['read_only', 'low_risk_write', 'approval_required', 'prohibited'].includes(
          body.risk_level
        )
          ? String(body.risk_level)
          : existing.risk_level;
      if (
        role !== 'owner' &&
        ((body.is_approved === true && (existing.risk_level !== 'read_only' || nextRiskLevel !== 'read_only')) ||
          (existing.risk_level === 'read_only' && nextRiskLevel !== 'read_only'))
      ) {
        throw new ForbiddenError('Only the workspace owner can approve or escalate write tools');
      }

      const sets: string[] = ['updated_at = now()'];
      const vals: unknown[] = [];
      const add = (col: string, val: unknown, cast = '') => {
        vals.push(val);
        sets.push(`${col} = $${vals.length}${cast}`);
      };

      if (typeof body.description === 'string') add('description', body.description.trim());
      if (typeof body.endpoint_path === 'string') add('endpoint_path', body.endpoint_path.trim() || '/');
      if (['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(body.http_method)) {
        add('http_method', body.http_method);
      }
      if (body.response_mapping && typeof body.response_mapping === 'object') {
        add('response_mapping', JSON.stringify(body.response_mapping), '::jsonb');
      }
      if (Array.isArray(body.required_fields)) {
        add(
          'required_fields',
          (body.required_fields as unknown[]).filter((r): r is string => typeof r === 'string')
        );
      }
      if (
        ['read_only', 'low_risk_write', 'approval_required', 'prohibited'].includes(
          body.risk_level
        )
      ) {
        add('risk_level', body.risk_level);
      }
      if (typeof body.is_approved === 'boolean') add('is_approved', body.is_approved);
      if (typeof body.is_enabled === 'boolean') add('is_enabled', body.is_enabled);
      if (typeof body.requires_approval === 'boolean') {
        add('requires_approval', body.requires_approval);
      }

      vals.push(toolId, id, accountId);
      const { rows } = await client.query(
        `UPDATE public.integration_tools
         SET ${sets.join(', ')}
         WHERE id = $${vals.length - 2} AND integration_id = $${vals.length - 1} AND account_id = $${vals.length}
         RETURNING *`,
        vals
      );
      return rows[0] ?? null;
    });

    if (!updated) {
      return NextResponse.json({ error: 'Tool not found' }, { status: 404 });
    }
    return NextResponse.json({ tool: updated });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string; toolId: string }> }
) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const { id, toolId } = await params;

    const deleted = await withTenantTransaction({ accountId, userId }, async (client) => {
      const { rowCount } = await client.query(
        `DELETE FROM public.integration_tools
         WHERE id = $1 AND integration_id = $2 AND account_id = $3`,
        [toolId, id, accountId]
      );
      return (rowCount ?? 0) > 0;
    });

    if (!deleted) {
      return NextResponse.json({ error: 'Tool not found' }, { status: 404 });
    }
    return NextResponse.json({ deleted: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
