import { NextResponse } from 'next/server';
import { requireSuperAdmin, toAdminErrorResponse } from '@/lib/admin/auth';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  assignPlanToCompany,
  getCompanyEntitlementDetailsForAdmin,
  listPlansForAdmin,
  PlanAdminError,
  updateCompanyOverrides,
} from '@/lib/admin/plans';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ companyId: string }> }
) {
  try {
    await requireSuperAdmin();
    const { companyId } = await params;
    const [details, plans] = await Promise.all([
      getCompanyEntitlementDetailsForAdmin(companyId),
      listPlansForAdmin(),
    ]);
    return NextResponse.json({ ...details, availablePlans: plans });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ companyId: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const admin = await requireSuperAdmin({
      allowedRoles: ['super_admin', 'billing_admin'],
    });
    const { companyId } = await params;
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const ipAddress =
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null;
    const reason = typeof body.reason === 'string' ? body.reason : '';

    if (body.action === 'assign_plan' && typeof body.planId === 'string') {
      await assignPlanToCompany({
        companyId,
        planId: body.planId,
        mode: body.mode === 'next_renewal' ? 'next_renewal' : 'immediate',
        reason,
        admin,
        ipAddress,
      });
      return NextResponse.json({ success: true });
    }

    if (body.action === 'update_overrides') {
      await updateCompanyOverrides({
        companyId,
        limitOverrides:
          body.limitOverrides && typeof body.limitOverrides === 'object'
            ? body.limitOverrides
            : undefined,
        featureOverrides:
          body.featureOverrides && typeof body.featureOverrides === 'object'
            ? body.featureOverrides
            : undefined,
        resetLimitKeys: Array.isArray(body.resetLimitKeys)
          ? body.resetLimitKeys
          : undefined,
        resetFeatureKeys: Array.isArray(body.resetFeatureKeys)
          ? body.resetFeatureKeys
          : undefined,
        reason,
        admin,
        ipAddress,
      });
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: 'Unsupported action' }, { status: 400 });
  } catch (err) {
    if (err instanceof PlanAdminError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return toAdminErrorResponse(err);
  }
}
