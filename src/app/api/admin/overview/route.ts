import { NextResponse } from 'next/server';
import { requireSuperAdmin, toAdminErrorResponse } from '@/lib/admin/auth';
import { getPlatformMonitoringOverview } from '@/lib/admin/monitoring';
import { resolveUtcDateRange } from '@/lib/monitoring/date-ranges';

export async function GET(request: Request) {
  try {
    await requireSuperAdmin({
      allowedRoles: ['super_admin', 'support_admin', 'billing_admin'],
    });

    const url = new URL(request.url);
    const range = resolveUtcDateRange({
      preset: url.searchParams.get('preset'),
      start: url.searchParams.get('start'),
      end: url.searchParams.get('end'),
    });
    const companyId = url.searchParams.get('companyId');

    const overview = await getPlatformMonitoringOverview({ range, companyId });
    return NextResponse.json(overview);
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
