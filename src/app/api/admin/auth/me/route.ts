import { NextResponse } from 'next/server';
import { requireSuperAdmin, toAdminErrorResponse } from '@/lib/admin/auth';

export async function GET() {
  try {
    const admin = await requireSuperAdmin({
      allowPendingMfa: true,
      allowedRoles: ['super_admin', 'support_admin', 'billing_admin'],
    });
    return NextResponse.json({ admin });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
