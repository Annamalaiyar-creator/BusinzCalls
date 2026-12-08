import { NextResponse } from 'next/server';
import { requireSuperAdmin, toAdminErrorResponse } from '@/lib/admin/auth';
import {
  generateMonitoringCsvExport,
  type MonitoringReportType,
} from '@/lib/admin/monitoring';
import { resolveUtcDateRange } from '@/lib/monitoring/date-ranges';

const ALLOWED_TYPES: MonitoringReportType[] = [
  'company_usage',
  'subscription_usage',
  'ai_usage',
  'whatsapp_usage',
  'api_usage',
  'integration_failures',
  'platform_activity',
];

export async function GET(request: Request) {
  try {
    const admin = await requireSuperAdmin({
      allowedRoles: ['super_admin', 'support_admin', 'billing_admin'],
    });
    const url = new URL(request.url);
    const rawType = url.searchParams.get('type') ?? 'company_usage';
    const reportType: MonitoringReportType = ALLOWED_TYPES.includes(
      rawType as MonitoringReportType
    )
      ? (rawType as MonitoringReportType)
      : 'company_usage';

    const range = resolveUtcDateRange({
      preset: url.searchParams.get('preset'),
      start: url.searchParams.get('start'),
      end: url.searchParams.get('end'),
    });
    const companyId = url.searchParams.get('companyId');

    const { filename, csv } = await generateMonitoringCsvExport({
      reportType,
      range,
      companyId,
      admin,
      ipAddress:
        request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
    });

    return new NextResponse(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
