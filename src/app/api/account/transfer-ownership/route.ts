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
        const { rows } = await client.query<{ user_id: string }>(
          `SELECT p.user_id
           FROM public.profiles p
           LEFT JOIN public.account_memberships m
             ON m.user_id = p.user_id AND m.account_id = $2 AND m.is_active = true
           WHERE p.user_id = $1 AND (p.account_id = $2 OR m.id IS NOT NULL)
           LIMIT 1`,
          [newOwnerUserId, ctx.accountId]
        );
        if (rows.length === 0) {
          return { status: 400, error: 'Target user is not a member of this account' };
        }

        await client.query(
          `UPDATE public.profiles
           SET account_role = 'admin', updated_at = now()
           WHERE user_id = $1 AND account_id = $2`,
          [ctx.userId, ctx.accountId]
        );
        await client.query(
          `UPDATE public.profiles
           SET account_role = 'owner', updated_at = now()
           WHERE user_id = $1 AND account_id = $2`,
          [newOwnerUserId, ctx.accountId]
        );
        await client.query(
          `UPDATE public.account_memberships
           SET role = 'admin', updated_at = now()
           WHERE user_id = $1 AND account_id = $2`,
          [ctx.userId, ctx.accountId]
        ).catch(() => {});
        await client.query(
          `UPDATE public.account_memberships
           SET role = 'owner', updated_at = now()
           WHERE user_id = $1 AND account_id = $2`,
          [newOwnerUserId, ctx.accountId]
        ).catch(() => {});
        await client.query(
          `UPDATE public.workspace_employees
           SET role = 'admin', updated_at = now()
           WHERE user_id = $1 AND account_id = $2`,
          [ctx.userId, ctx.accountId]
        ).catch(() => {});
        await client.query(
          `UPDATE public.workspace_employees
           SET role = 'owner', updated_at = now()
           WHERE user_id = $1 AND account_id = $2`,
          [newOwnerUserId, ctx.accountId]
        ).catch(() => {});
        await client.query(
          `UPDATE public.accounts
           SET owner_user_id = $1, updated_at = now()
           WHERE id = $2`,
          [newOwnerUserId, ctx.accountId]
        );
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
