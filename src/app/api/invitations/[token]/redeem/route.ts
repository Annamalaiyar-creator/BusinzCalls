import { NextResponse } from 'next/server';

import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { hashInviteToken } from '@/lib/auth/invitations';
import { redeemInvitationForExistingUser } from '@/lib/auth/redeem-invitation';
import { getActiveNativeSession } from '@/lib/auth/session';
import { query } from '@/lib/db/pool';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import {
  checkRateLimit,
  getClientIp,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function POST(
  request: Request,
  { params }: { params: Promise<{ token: string }> }
) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const ip = getClientIp(request);
  const limit = checkRateLimit(`redeem:${ip}`, RATE_LIMITS.invitationRedeem);
  if (!limit.success) return rateLimitResponse(limit);

  const { token } = await params;
  if (!token || typeof token !== 'string') {
    return NextResponse.json(
      { error: t('invitations.missingToken') },
      { status: 400 }
    );
  }

  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json(
      { error: t('common.unauthorized') },
      { status: 401 }
    );
  }

  const tokenHash = hashInviteToken(token);

  try {
    const result = await redeemInvitationForExistingUser({
      tokenHash,
      userId: session.userId,
      userEmail: session.email,
    });

    if (result.status !== 200 || !result.accountId) {
      return NextResponse.json(
        { error: result.errorMessage || t('invitations.redeemFailed') },
        { status: result.status }
      );
    }

    await runWithTenantScopeSafe(
      { accountId: result.accountId, userId: session.userId },
      () =>
        query(
          `UPDATE public.user_sessions
           SET account_id = $1, last_seen_at = now()
           WHERE id = $2 AND user_id = $3 AND revoked_at IS NULL`,
          [result.accountId, session.sessionId, session.userId]
        )
    );

    return NextResponse.json({
      ok: true,
      accountId: result.accountId,
      role: result.role,
    });
  } catch (err) {
    console.error('[redeem] error:', err);
    return NextResponse.json(
      { error: t('invitations.redeemFailed') },
      { status: 500 }
    );
  }
}
