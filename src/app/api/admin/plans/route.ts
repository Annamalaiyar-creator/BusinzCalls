import { NextResponse } from 'next/server';
import { requireSuperAdmin, toAdminErrorResponse } from '@/lib/admin/auth';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  createPlan,
  duplicatePlan,
  listPlansForAdmin,
  PlanAdminError,
  type PlanType,
} from '@/lib/admin/plans';

export async function GET() {
  try {
    await requireSuperAdmin();
    const plans = await listPlansForAdmin();
    return NextResponse.json({ plans });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const admin = await requireSuperAdmin({
      allowedRoles: ['super_admin', 'billing_admin'],
    });
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const ipAddress =
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null;

    if (body.action === 'duplicate' && typeof body.sourcePlanId === 'string') {
      const result = await duplicatePlan({
        sourcePlanId: body.sourcePlanId,
        newCode: typeof body.code === 'string' ? body.code : undefined,
        newName: typeof body.name === 'string' ? body.name : undefined,
        admin,
        ipAddress,
      });
      return NextResponse.json({ success: true, ...result }, { status: 201 });
    }

    if (typeof body.code !== 'string' || typeof body.name !== 'string') {
      return NextResponse.json(
        { error: 'Plan code and name are required' },
        { status: 400 }
      );
    }

    const planType: PlanType =
      body.planType === 'trial' ||
      body.planType === 'enterprise' ||
      body.planType === 'complimentary' ||
      body.planType === 'internal'
        ? body.planType
        : 'commercial';

    const result = await createPlan({
      code: body.code,
      name: body.name,
      description: typeof body.description === 'string' ? body.description : null,
      planType,
      currency: typeof body.currency === 'string' ? body.currency : 'INR',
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
        typeof body.displayOrder === 'number' ? body.displayOrder : 0,
      isActive: body.isActive !== false,
      limits: body.limits ?? {},
      features: body.features ?? {},
      admin,
      ipAddress,
    });

    return NextResponse.json({ success: true, ...result }, { status: 201 });
  } catch (err) {
    if (err instanceof PlanAdminError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return toAdminErrorResponse(err);
  }
}
