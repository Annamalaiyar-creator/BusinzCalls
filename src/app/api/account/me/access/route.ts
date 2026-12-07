import { NextResponse } from 'next/server';
import { getCurrentEmployeeContext, toErrorResponse } from '@/lib/auth/account';
import {
  getRestrictedEmployeeSections,
  isRestrictedEmployeeView,
} from '@/lib/auth/permissions';

export async function GET() {
  try {
    const ctx = await getCurrentEmployeeContext();
    const restrictedEmployeeView = isRestrictedEmployeeView({
      role: ctx.role,
      accessMode: ctx.accessMode,
    });
    const allowedSections = getRestrictedEmployeeSections(ctx.permissions);

    return NextResponse.json({
      userId: ctx.userId,
      accountId: ctx.accountId,
      role: ctx.role,
      accessMode: ctx.accessMode,
      permissions: ctx.permissions,
      assignedWhatsappConfigIds: ctx.assignedWhatsappConfigIds,
      restrictedEmployeeView,
      allowedSections,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
