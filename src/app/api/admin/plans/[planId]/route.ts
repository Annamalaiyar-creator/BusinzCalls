import { NextResponse } from 'next/server';
import { requireSuperAdmin, toAdminErrorResponse } from '@/lib/admin/auth';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  PlanAdminError,
  previewPlanVersionImpact,
  setPlanLifecycleStatus,
  updatePlanVersion,
} from '@/lib/admin/plans';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ planId: string }> }
) {
  try {
    await requireSuperAdmin();
    const { planId } = await params;
    const impact = await previewPlanVersionImpact(planId);
    return NextResponse.json(impact);
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ planId: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const admin = await requireSuperAdmin({
      allowedRoles: ['super_admin', 'billing_admin'],
    });
    const { planId } = await params;
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const ipAddress =
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null;

    if (body.action === 'status') {
      await setPlanLifecycleStatus({
        planId,
        isActive:
          typeof body.isActive === 'boolean' ? body.isActive : undefined,
        archive: typeof body.archive === 'boolean' ? body.archive : undefined,
        reason: typeof body.reason === 'string' ? body.reason : '',
        admin,
        ipAddress,
      });
      return NextResponse.json({ success: true });
    }

    const applyScope =
      body.applyScope === 'selected_companies' ||
      body.applyScope === 'next_renewal'
        ? body.applyScope
        : 'new_only';

    const result = await updatePlanVersion({
      planId,
      name: typeof body.name === 'string' ? body.name : undefined,
      description:
        typeof body.description === 'string' ? body.description : undefined,
      currency: typeof body.currency === 'string' ? body.currency : undefined,
      priceMonthly:
        typeof body.priceMonthly === 'number' ? body.priceMonthly : null,
      priceQuarterly:
        typeof body.priceQuarterly === 'number' ? body.priceQuarterly : null,
      priceAnnual:
        typeof body.priceAnnual === 'number' ? body.priceAnnual : null,
      customDurationDays:
        typeof body.customDurationDays === 'number'
          ? body.customDurationDays
          : null,
      trialDays: typeof body.trialDays === 'number' ? body.trialDays : null,
      displayOrder:
        typeof body.displayOrder === 'number' ? body.displayOrder : undefined,
      limits: body.limits ?? {},
      features: body.features ?? {},
      changeNotes: typeof body.changeNotes === 'string' ? body.changeNotes : '',
      applyScope,
      selectedAccountIds: Array.isArray(body.selectedAccountIds)
        ? body.selectedAccountIds.filter((x: unknown): x is string => typeof x === 'string')
        : undefined,
      admin,
      ipAddress,
    });

    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    if (err instanceof PlanAdminError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return toAdminErrorResponse(err);
  }
}
