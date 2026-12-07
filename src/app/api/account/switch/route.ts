import { NextResponse } from 'next/server';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { getActiveNativeSession } from '@/lib/auth/session';
import { query } from '@/lib/db/pool';
import { getCompanyEntitlement } from '@/lib/entitlements/service';

export async function POST(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const targetAccountId =
    typeof body?.accountId === 'string' ? body.accountId.trim() : '';
  if (!targetAccountId) {
    return NextResponse.json(
      { error: 'accountId is required' },
      { status: 400 }
    );
  }

  // Strictly verify explicit membership in DB — never trust client IDs/headers
  const check = await query<{ role: string; status: string }>(
    `SELECT m.role, a.status
     FROM public.account_memberships m
     JOIN public.accounts a ON a.id = m.account_id
     WHERE m.user_id = $1
       AND m.account_id = $2
       AND m.is_active = true
     LIMIT 1`,
    [session.userId, targetAccountId]
  );

  const membership = check.rows[0];
  if (!membership) {
    return NextResponse.json(
      { error: 'You are not an active member of this company' },
      { status: 403 }
    );
  }
  if (
    membership.status === 'suspended' ||
    membership.status === 'cancelled'
  ) {
    return NextResponse.json(
      { error: 'Target company is suspended or cancelled' },
      { status: 403 }
    );
  }

  const entitlement = await getCompanyEntitlement(targetAccountId).catch(() => null);
  if (entitlement?.isSuspended || entitlement?.isCancelled) {
    return NextResponse.json(
      { error: 'Target company is suspended or cancelled' },
      { status: 403 }
    );
  }
  if (
    entitlement?.isBlocked &&
    membership.role !== 'owner' &&
    membership.role !== 'admin'
  ) {
    return NextResponse.json(
      { error: 'Target company access has expired. Contact your company owner to renew.' },
      { status: 403 }
    );
  }

  await query(
    `UPDATE public.user_sessions
     SET account_id = $1, last_seen_at = now()
     WHERE id = $2 AND user_id = $3 AND revoked_at IS NULL`,
    [targetAccountId, session.sessionId, session.userId]
  );

  return NextResponse.json({
    success: true,
    activeAccountId: targetAccountId,
    role: membership.role,
  });
}
