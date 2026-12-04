import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenantTransaction } from '@/lib/db/pool';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('admin');

    const limit = checkRateLimit(
      `admin:inviteRevoke:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;

    let rowCount = 0;
    try {
      const res = await withTenantTransaction(
        { accountId: ctx.accountId, userId: ctx.userId },
        (client) =>
          client.query(
            `DELETE FROM public.account_invitations
             WHERE id = $1 AND account_id = $2`,
            [id, ctx.accountId]
          )
      );
      rowCount = res.rowCount ?? 0;
    } catch (error) {
      console.error('[DELETE /api/account/invitations/[id]] error:', error);
      return NextResponse.json(
        { error: t('account.invitations.revokeFailed') },
        { status: 500 }
      );
    }

    if (rowCount === 0) {
      return NextResponse.json(
        { error: t('account.invitations.notFound') },
        { status: 404 }
      );
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
