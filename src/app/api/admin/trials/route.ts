import { NextResponse } from 'next/server';
import {
  requireSuperAdmin,
  toAdminErrorResponse,
} from '@/lib/admin/auth';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  listTrialsForAdmin,
  performTrialAction,
  TrialLifecycleError,
  type TrialActionType,
} from '@/lib/admin/trials';

const ALLOWED_ACTIONS: TrialActionType[] = [
  'start_trial',
  'extend_trial',
  'set_expiry',
  'grant_grace',
  'end_trial_early',
  'convert_paid',
  'convert_complimentary',
  'suspend',
  'reactivate',
];

export async function GET(request: Request) {
  try {
    await requireSuperAdmin();
    const url = new URL(request.url);
    const search = url.searchParams.get('q') ?? '';
    const filter = url.searchParams.get('filter') ?? 'all';
    const trials = await listTrialsForAdmin({ search, filter });
    return NextResponse.json({ trials });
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
      typeof body.action !== 'string' ||
      !ALLOWED_ACTIONS.includes(body.action as TrialActionType)
    ) {
      return NextResponse.json(
        { error: 'Valid companyId and action are required' },
        { status: 400 }
      );
    }

    const entitlement = await performTrialAction({
      companyId: body.companyId,
      action: body.action as TrialActionType,
      reason: typeof body.reason === 'string' ? body.reason : '',
      admin,
      ipAddress:
        request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
      expectedVersion:
        typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
      trialDays: typeof body.trialDays === 'number' ? body.trialDays : undefined,
      extendDays: typeof body.extendDays === 'number' ? body.extendDays : undefined,
      graceDays: typeof body.graceDays === 'number' ? body.graceDays : undefined,
      customStartsAt:
        typeof body.customStartsAt === 'string' ? body.customStartsAt : undefined,
      customEndsAt:
        typeof body.customEndsAt === 'string' ? body.customEndsAt : undefined,
      expiryBehavior:
        body.expiryBehavior === 'blocked' || body.expiryBehavior === 'read_only'
          ? body.expiryBehavior
          : undefined,
      enabledFeatures:
        body.enabledFeatures && typeof body.enabledFeatures === 'object'
          ? body.enabledFeatures
          : undefined,
    });

    return NextResponse.json({ success: true, entitlement });
  } catch (err) {
    if (err instanceof TrialLifecycleError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return toAdminErrorResponse(err);
  }
}
