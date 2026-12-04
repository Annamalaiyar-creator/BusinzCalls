import { NextResponse } from 'next/server';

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
        const { rows: invRows } = await client.query<{
          id: string;
          account_id: string;
          role: string;
          expires_at: string;
          accepted_at: string | null;
        }>(
          `SELECT id, account_id, role, expires_at::text AS expires_at, accepted_at::text AS accepted_at
           FROM public.account_invitations
           WHERE token_hash = $1
           FOR UPDATE`,
          [tokenHash]
        );
        const inv = invRows[0];
        if (!inv) {
          return { status: 400, error: 'Invitation not found' };
        }
        if (inv.accepted_at) {
          return { status: 400, error: 'Invitation already used' };
        }
        if (new Date(inv.expires_at).getTime() <= Date.now()) {
          return { status: 400, error: 'Invitation has expired' };
        }

        if (session.accountId === inv.account_id) {
          return { status: 409, error: 'You are already a member of this account' };
        }

        const { rows: dataCheck } = await client.query<{ has_data: boolean }>(
          `SELECT (
             EXISTS(SELECT 1 FROM public.contacts WHERE account_id = $1)
             OR EXISTS(SELECT 1 FROM public.conversations WHERE account_id = $1)
             OR EXISTS(SELECT 1 FROM public.whatsapp_config WHERE account_id = $1)
           ) AS has_data`,
          [session.accountId]
        );
        if (dataCheck[0]?.has_data) {
          return {
            status: 409,
            error: 'Current account already has data and cannot be merged automatically',
          };
        }

        await client.query(
          `UPDATE public.profiles
           SET account_id = $1, account_role = $2, updated_at = now()
           WHERE user_id = $3`,
          [inv.account_id, inv.role, session.userId]
        );

        await client.query(
          `UPDATE public.user_sessions
           SET account_id = $1
           WHERE user_id = $2 AND revoked_at IS NULL`,
          [inv.account_id, session.userId]
        );

        await client.query(
          `UPDATE public.account_invitations
           SET accepted_at = now(), accepted_by_user_id = $2
           WHERE id = $1`,
          [inv.id, session.userId]
        );

        return { status: 200 as const, accountId: inv.account_id };
      }
    );

    if (result.status !== 200) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    return NextResponse.json({ ok: true, accountId: result.accountId });
  } catch (err) {
    console.error('[redeem] error:', err);
    return NextResponse.json(
      { error: t('invitations.redeemFailed') },
      { status: 500 }
    );
  }
}
