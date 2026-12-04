import { NextResponse } from 'next/server';

import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { hashInviteToken } from '@/lib/auth/invitations';
import { getActiveNativeSession } from '@/lib/auth/session';
import { withTenantTransaction } from '@/lib/db/pool';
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
    const result = await withTenantTransaction(
      { accountId: session.accountId, userId: session.userId },
      async (client) => {
        const { rows } = await client.query<{
          status: number;
          error_message: string | null;
          account_id: string | null;
          role: string | null;
        }>(
          `SELECT status, error_message, account_id, role
           FROM public.redeem_account_invitation($1, $2, $3)`,
          [tokenHash, session.userId, session.email]
        );
        return rows[0];
      }
    );

    if (!result) {
      return NextResponse.json(
        { error: t('invitations.redeemFailed') },
        { status: 500 }
      );
    }

    if (result.status !== 200) {
      return NextResponse.json(
        { error: result.error_message || t('invitations.redeemFailed') },
        { status: result.status }
      );
    }

    return NextResponse.json({
      ok: true,
      accountId: result.account_id,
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
