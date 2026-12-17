// ============================================================
// DELETE /api/account/api-keys/[id] — revoke a key.
//
// Soft revoke: sets `revoked_at` rather than deleting the row, so
// the key's name/prefix stay visible in the roster as an audit
// trail ("this key existed and was turned off") and so the auth
// path's liveness check (`findActiveKeyByHash` filters revoked
// rows) starts rejecting it immediately. Admin+, enforced here and
// by the `api_keys_update` RLS policy.
//
// Revocation is effective on the next request: once `revoked_at` is
// set, `findActiveKeyByHash` returns null and the key 401s.
// ============================================================

import { NextResponse } from 'next/server';

import { toErrorResponse, withRole } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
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
    return await withRole('admin', async (ctx) => {
      const limit = checkRateLimit(
        `admin:apiKeyRevoke:${ctx.userId}`,
        RATE_LIMITS.adminAction
      );
      if (!limit.success) return rateLimitResponse(limit);

      const { id } = await params;

      let data: { id: string } | undefined;
      try {
        const res = await query<{ id: string }>(
          `UPDATE public.api_keys
           SET revoked_at = now()
           WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL
           RETURNING id`,
          [id, ctx.accountId]
        );
        data = res.rows[0];
      } catch (error) {
        console.error('[DELETE /api/account/api-keys/[id]] error:', error);
        return NextResponse.json(
          { error: t('account.apiKeys.revokeFailed') },
          { status: 500 }
        );
      }
      if (!data) {
        // Either no such key in this account, or it was already revoked.
        return NextResponse.json(
          { error: t('account.apiKeys.notFoundOrRevoked') },
          { status: 404 }
        );
      }

      return NextResponse.json({ success: true });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
