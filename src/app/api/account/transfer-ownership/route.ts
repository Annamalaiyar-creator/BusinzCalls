import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenantTransaction } from '@/lib/db/pool';
import { assertCompanyOperationalWrite } from '@/lib/entitlements/service';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

function looksLikeUuid(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
  );
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('owner');
    await assertCompanyOperationalWrite(ctx.accountId);

    const limit = checkRateLimit(
      `admin:transferOwnership:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      newOwnerUserId?: unknown;
    } | null;
    const newOwnerUserId = body?.newOwnerUserId;

    if (!looksLikeUuid(newOwnerUserId)) {
      return NextResponse.json(
        { error: t('account.newOwnerInvalid') },
        { status: 400 }
      );
    }

    if (newOwnerUserId === ctx.userId) {
      return NextResponse.json(
        { error: 'You already own this account' },
        { status: 400 }
      );
    }

    const result = await withTenantTransaction(
      { accountId: ctx.accountId, userId: ctx.userId },
      async (client) => {
        const { rows } = await client.query<{ transferred: boolean }>(
          `SELECT public.transfer_account_ownership($1::uuid, $2::uuid, $3::uuid) AS transferred`,
          [ctx.accountId, ctx.userId, newOwnerUserId]
        );
        if (!rows[0]?.transferred) {
          return { status: 400, error: 'Target user is not a member of this account' };
        }
        return { status: 200 as const };
      }
    );

    if (result.status !== 200) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
