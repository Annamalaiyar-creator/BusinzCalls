import { NextResponse } from 'next/server';
import {
  requireSuperAdmin,
  toAdminErrorResponse,
} from '@/lib/admin/auth';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  activateManualSubscription,
  listSubscriptionsForAdmin,
  TrialLifecycleError,
  type BillingCycle,
} from '@/lib/admin/trials';

const ALLOWED_CYCLES: BillingCycle[] = [
  'monthly',
  'quarterly',
  'annual',
  'custom',
  'complimentary',
  'internal',
];

export async function GET(request: Request) {
  try {
    await requireSuperAdmin();
    const url = new URL(request.url);
    const companyId = url.searchParams.get('companyId') ?? undefined;
    const data = await listSubscriptionsForAdmin({ companyId });
    return NextResponse.json(data);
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
    if (
      !body ||
      typeof body.companyId !== 'string' ||
      typeof body.billingCycle !== 'string' ||
      !ALLOWED_CYCLES.includes(body.billingCycle as BillingCycle)
    ) {
      return NextResponse.json(
        { error: 'Valid companyId and billingCycle are required' },
        { status: 400 }
      );
    }

    const accessType =
      body.accessType === 'complimentary' || body.accessType === 'internal'
        ? body.accessType
        : 'paid';

    const subscription = await activateManualSubscription({
      companyId: body.companyId,
      accessType,
      billingCycle: body.billingCycle as BillingCycle,
      subscriptionReference:
        typeof body.subscriptionReference === 'string'
          ? body.subscriptionReference
          : null,
      amountReceived:
        typeof body.amountReceived === 'number' ? body.amountReceived : null,
      currency: typeof body.currency === 'string' ? body.currency : 'INR',
      paymentDate:
        typeof body.paymentDate === 'string' ? body.paymentDate : null,
      paymentReference:
        typeof body.paymentReference === 'string' ? body.paymentReference : null,
      startsAt: typeof body.startsAt === 'string' ? body.startsAt : undefined,
      endsAt: typeof body.endsAt === 'string' ? body.endsAt : undefined,
      notes: typeof body.notes === 'string' ? body.notes : '',
      admin,
      ipAddress:
        request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
    });

    return NextResponse.json({ success: true, subscription }, { status: 201 });
  } catch (err) {
    if (err instanceof TrialLifecycleError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return toAdminErrorResponse(err);
  }
}
