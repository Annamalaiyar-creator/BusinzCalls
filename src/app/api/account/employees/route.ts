import { NextResponse } from 'next/server';
import { withPermission, toErrorResponse } from '@/lib/auth/account';
import { assertCompanyOperationalWrite } from '@/lib/entitlements/service';
import {
  assertFeatureEnabled,
  commitResourceReservation,
  releaseResourceReservation,
  reserveResourceQuota,
} from '@/lib/entitlements/quotas';
import {
  listWorkspaceEmployees,
  upsertWorkspaceEmployee,
} from '@/lib/auth/employees';
import {
  assertCanGrantRoleAndPermissions,
  isAccessMode,
} from '@/lib/auth/permissions';

export async function GET() {
  try {
    return await withPermission('members.manage', async (ctx) => {
      await assertCompanyOperationalWrite(ctx.accountId);
      const employees = await listWorkspaceEmployees({ accountId: ctx.accountId });
      return NextResponse.json({ employees });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    return await withPermission('members.manage', async (ctx) => {
      await assertCompanyOperationalWrite(ctx.accountId);
    const body = await request.json().catch(() => null);
    if (!body || typeof body.full_name !== 'string' || !body.full_name.trim()) {
      return NextResponse.json(
        { error: 'Employee full_name is required' },
        { status: 400 }
      );
    }

    const role =
      body.role === 'admin' || body.role === 'manager' || body.role === 'employee'
        ? body.role
        : 'employee';

    if (role === 'admin' && ctx.role !== 'owner' && ctx.role !== 'admin') {
      return NextResponse.json(
        { error: 'Only Owner or Admin can assign Admin role' },
        { status: 403 }
      );
    }

    const accessMode = isAccessMode(body.access_mode)
      ? body.access_mode
      : 'limited_access';

    if (accessMode === 'full_access' && ctx.role !== 'owner' && role === 'employee') {
      return NextResponse.json(
        { error: 'Employees should use limited_access, custom_access, or whatsapp_only' },
        { status: 400 }
      );
    }

    if (accessMode === 'custom_access') {
      await assertFeatureEnabled(ctx.accountId, 'custom_permissions');
    }

    try {
      assertCanGrantRoleAndPermissions({
        actorRole: ctx.role,
        actorPermissions: ctx.permissions,
        targetRole: role,
        targetPermissions:
          body.permissions && typeof body.permissions === 'object'
            ? (body.permissions as Record<string, unknown>)
            : undefined,
      });
    } catch (escErr) {
      return NextResponse.json(
        { error: escErr instanceof Error ? escErr.message : 'Forbidden' },
        { status: 403 }
      );
    }

    const empResv = await reserveResourceQuota({
      accountId: ctx.accountId,
      resourceKey: 'employees',
    });
    const roleResv =
      role === 'admin' || role === 'manager'
        ? await reserveResourceQuota({
            accountId: ctx.accountId,
            resourceKey: role === 'admin' ? 'admins' : 'managers',
          }).catch(async (err) => {
            await releaseResourceReservation(empResv.reservationId);
            throw err;
          })
        : null;

    let employee;
    try {
      employee = await upsertWorkspaceEmployee({
        accountId: ctx.accountId,
        actorUserId: ctx.userId,
        userId: typeof body.user_id === 'string' && body.user_id.trim() ? body.user_id.trim() : null,
        employeeCode: typeof body.employee_code === 'string' ? body.employee_code : null,
        fullName: body.full_name.trim(),
        email: typeof body.email === 'string' ? body.email.trim() || null : null,
        phone: typeof body.phone === 'string' ? body.phone.trim() || null : null,
        role,
        accessMode,
        permissions:
          body.permissions && typeof body.permissions === 'object'
            ? (body.permissions as Record<string, boolean>)
            : {},
        assignedWhatsappConfigIds: Array.isArray(body.assigned_whatsapp_config_ids)
          ? body.assigned_whatsapp_config_ids.filter(
              (id: unknown): id is string => typeof id === 'string' && id.trim().length > 0
            )
          : [],
        whatsappAccessLevels:
          body.whatsapp_access_levels && typeof body.whatsapp_access_levels === 'object'
            ? body.whatsapp_access_levels
            : undefined,
        department: typeof body.department === 'string' ? body.department : null,
        branch: typeof body.branch === 'string' ? body.branch : null,
        reportingManagerId:
          typeof body.reporting_manager_id === 'string' && body.reporting_manager_id.trim()
            ? body.reporting_manager_id.trim()
            : null,
        teamId:
          typeof body.team_id === 'string' && body.team_id.trim()
            ? body.team_id.trim()
            : null,
        isActive: typeof body.is_active === 'boolean' ? body.is_active : true,
        notes: typeof body.notes === 'string' ? body.notes.trim() || null : null,
      });
      await commitResourceReservation(empResv.reservationId);
      if (roleResv) await commitResourceReservation(roleResv.reservationId);
    } catch (err) {
      await releaseResourceReservation(empResv.reservationId);
      if (roleResv) await releaseResourceReservation(roleResv.reservationId);
      throw err;
    }

      return NextResponse.json({ employee }, { status: 201 });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
