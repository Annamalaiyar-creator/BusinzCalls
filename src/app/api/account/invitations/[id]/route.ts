import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenantTransaction } from '@/lib/db/pool';
import { recordWorkspaceAccessAudit } from '@/lib/auth/teams';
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
        async (client) => {
          const upd = await client.query(
            `UPDATE public.account_invitations
             SET revoked_at = now()
             WHERE id = $1 AND account_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
            [id, ctx.accountId]
          );
          if ((upd.rowCount ?? 0) > 0) {
            await recordWorkspaceAccessAudit({
              accountId: ctx.accountId,
              actorUserId: ctx.userId,
              action: 'invitation.revoked',
              resourceType: 'account_invitation',
              resourceId: id,
              client,
            });
          }
          return upd;
        }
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
