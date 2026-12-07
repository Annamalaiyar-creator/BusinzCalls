import { NextResponse } from 'next/server';
import { requirePermission, toErrorResponse } from '@/lib/auth/account';
import { upsertWorkspaceEmployee } from '@/lib/auth/employees';
import { isAccessMode } from '@/lib/auth/permissions';
import { withTenantTransaction } from '@/lib/db/pool';

type Params = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Params) {
  try {
    const ctx = await requirePermission('members.manage');
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
    }

    const existing = await withTenantTransaction(
      { accountId: ctx.accountId, userId: ctx.userId },
      async (client) => {
        const res = await client.query<{
          id: string;
          role: string;
          full_name: string;
          email: string | null;
          phone: string | null;
          access_mode: string;
          permissions: Record<string, boolean>;
          assigned_whatsapp_config_ids: string[];
          is_active: boolean;
          notes: string | null;
        }>(
          `SELECT id, role, full_name, email, phone, access_mode, permissions,
                  assigned_whatsapp_config_ids, is_active, notes
           FROM public.workspace_employees
           WHERE id = $1 AND account_id = $2
           LIMIT 1`,
          [id, ctx.accountId]
        );
        return res.rows[0] ?? null;
      }
    );

    if (!existing) {
      return NextResponse.json({ error: 'Employee not found' }, { status: 404 });
    }

    if (existing.role === 'owner' && ctx.role !== 'owner') {
      return NextResponse.json(
        { error: 'Only the workspace Owner can edit the Owner record' },
        { status: 403 }
      );
    }

    const role =
      body.role === 'admin' || body.role === 'manager' || body.role === 'employee'
        ? body.role
        : existing.role === 'admin' || existing.role === 'manager'
          ? existing.role
          : 'employee';

    const accessMode = isAccessMode(body.access_mode)
      ? body.access_mode
      : isAccessMode(existing.access_mode)
        ? existing.access_mode
        : 'limited_access';

    const employee = await upsertWorkspaceEmployee({
      accountId: ctx.accountId,
      actorUserId: ctx.userId,
      employeeId: id,
      fullName:
        typeof body.full_name === 'string' && body.full_name.trim()
          ? body.full_name.trim()
          : existing.full_name,
      email:
        body.email !== undefined
          ? typeof body.email === 'string'
            ? body.email.trim() || null
            : null
          : existing.email,
      phone:
        body.phone !== undefined
          ? typeof body.phone === 'string'
            ? body.phone.trim() || null
            : null
          : existing.phone,
      role,
      accessMode,
      permissions:
        body.permissions && typeof body.permissions === 'object'
          ? (body.permissions as Record<string, boolean>)
          : existing.permissions,
      assignedWhatsappConfigIds: Array.isArray(body.assigned_whatsapp_config_ids)
        ? body.assigned_whatsapp_config_ids.filter(
            (cid: unknown): cid is string => typeof cid === 'string' && cid.trim().length > 0
          )
        : existing.assigned_whatsapp_config_ids,
      isActive:
        typeof body.is_active === 'boolean' ? body.is_active : existing.is_active,
      notes:
        body.notes !== undefined
          ? typeof body.notes === 'string'
            ? body.notes.trim() || null
            : null
          : existing.notes,
    });

    return NextResponse.json({ employee });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    const ctx = await requirePermission('members.manage');
    const { id } = await params;

    const deleted = await withTenantTransaction(
      { accountId: ctx.accountId, userId: ctx.userId },
      async (client) => {
        const res = await client.query<{ role: string }>(
          `SELECT role FROM public.workspace_employees WHERE id = $1 AND account_id = $2 LIMIT 1`,
          [id, ctx.accountId]
        );
        if (res.rows.length === 0) return 'NOT_FOUND' as const;
        if (res.rows[0].role === 'owner') return 'OWNER' as const;

        await client.query(
          `DELETE FROM public.workspace_employees WHERE id = $1 AND account_id = $2`,
          [id, ctx.accountId]
        );
        return 'OK' as const;
      }
    );

    if (deleted === 'NOT_FOUND') {
      return NextResponse.json({ error: 'Employee not found' }, { status: 404 });
    }
    if (deleted === 'OWNER') {
      return NextResponse.json(
        { error: 'Workspace Owner cannot be removed' },
        { status: 403 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
