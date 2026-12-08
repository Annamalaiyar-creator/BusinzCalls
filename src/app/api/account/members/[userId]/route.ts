import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isAccountRole } from '@/lib/auth/roles';
import { withTenantTransaction } from '@/lib/db/pool';
import { assertCompanyOperationalWrite } from '@/lib/entitlements/service';
import {
  commitResourceReservation,
  releaseResourceReservation,
  reserveResourceQuota,
} from '@/lib/entitlements/quotas';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ userId: string }> }
) {
  try {
    const ctx = await requireRole('admin');

    const limit = checkRateLimit(
      `admin:memberRole:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { userId } = await params;

    const body = (await request.json().catch(() => null)) as {
      role?: unknown;
    } | null;
    const role = body?.role;

    if (!isAccountRole(role)) {
      return NextResponse.json(
        { error: t('account.members.roleInvalid') },
        { status: 400 }
      );
    }

    if (role === 'owner') {
      return NextResponse.json(
        { error: t('account.members.useTransferOwnership') },
        { status: 400 }
      );
    }

    if (userId === ctx.userId) {
      return NextResponse.json(
        { error: 'Cannot change your own role' },
        { status: 400 }
      );
    }

    await assertCompanyOperationalWrite(ctx.accountId);

    const currentRoleRes = await withTenantTransaction(
      { accountId: ctx.accountId, userId: ctx.userId },
      async (client) => {
        const r = await client.query<{ account_role: string }>(
          `SELECT COALESCE(m.role, p.account_role) AS account_role
           FROM public.profiles p
           LEFT JOIN public.account_memberships m
             ON m.user_id = p.user_id AND m.account_id = $2 AND m.is_active = true
           WHERE p.user_id = $1 AND (p.account_id = $2 OR m.id IS NOT NULL)
           LIMIT 1`,
          [userId, ctx.accountId]
        );
        return r.rows[0] ?? null;
      }
    );

    if (!currentRoleRes) {
      return NextResponse.json({ error: 'Member not found in this account' }, { status: 400 });
    }
    if (currentRoleRes.account_role === 'owner') {
      return NextResponse.json({ error: 'Cannot change the account owner role' }, { status: 403 });
    }
    if (currentRoleRes.account_role === 'admin' && ctx.role !== 'owner') {
      return NextResponse.json({ error: 'Only workspace owner can modify an admin' }, { status: 403 });
    }

    const roleQuotaKey =
      role === 'admin' && currentRoleRes.account_role !== 'admin'
        ? ('admins' as const)
        : null;
    const quotaResv = roleQuotaKey
      ? await reserveResourceQuota({ accountId: ctx.accountId, resourceKey: roleQuotaKey })
      : null;

    try {
      await withTenantTransaction(
        { accountId: ctx.accountId, userId: ctx.userId },
        async (client) => {
          await client.query(
            `UPDATE public.profiles
             SET account_role = $1, updated_at = now()
             WHERE user_id = $2 AND account_id = $3`,
            [role, userId, ctx.accountId]
          );
          await client.query(
            `UPDATE public.account_memberships
             SET role = $1, updated_at = now()
             WHERE user_id = $2 AND account_id = $3`,
            [role, userId, ctx.accountId]
          ).catch(() => {});
          await client.query(
            `UPDATE public.workspace_employees
             SET role = $1, updated_at = now()
             WHERE user_id = $2 AND account_id = $3`,
            [role, userId, ctx.accountId]
          ).catch(() => {});
        }
      );
      if (quotaResv) await commitResourceReservation(quotaResv.reservationId);
    } catch (err) {
      if (quotaResv) await releaseResourceReservation(quotaResv.reservationId);
      throw err;
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ userId: string }> }
) {
  try {
    const ctx = await requireRole('admin');

    const limit = checkRateLimit(
      `admin:memberRemove:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { userId } = await params;

    await assertCompanyOperationalWrite(ctx.accountId);

    if (userId === ctx.userId) {
      return NextResponse.json(
        { error: 'Cannot remove yourself from the account' },
        { status: 400 }
      );
    }

    const result = await withTenantTransaction(
      { accountId: ctx.accountId, userId: ctx.userId },
      async (client) => {
        const { rows } = await client.query<{
          account_role: string;
          full_name: string | null;
          is_primary_account: boolean;
        }>(
          `SELECT COALESCE(m.role, p.account_role) AS account_role,
                  p.full_name,
                  (p.account_id = $2) AS is_primary_account
           FROM public.profiles p
           LEFT JOIN public.account_memberships m
             ON m.user_id = p.user_id AND m.account_id = $2 AND m.is_active = true
           WHERE p.user_id = $1 AND (p.account_id = $2 OR m.id IS NOT NULL)
           LIMIT 1`,
          [userId, ctx.accountId]
        );
        const target = rows[0];
        if (!target) {
          return { status: 400, error: 'Member not found in this account' };
        }
        if (target.account_role === 'owner') {
          return { status: 403, error: 'Cannot remove the account owner' };
        }
        if (target.account_role === 'admin' && ctx.role !== 'owner') {
          return { status: 403, error: 'Only workspace owner can remove an admin' };
        }

        let newPersonalAccountId: string | null = null;
        if (target.is_primary_account) {
          const acctRes = await client.query<{ id: string }>(
            `INSERT INTO public.accounts (name, owner_user_id)
             VALUES ($1, $2)
             RETURNING id`,
            [
              target.full_name ? `${target.full_name}'s Account` : 'Personal Account',
              userId,
            ]
          );
          newPersonalAccountId = acctRes.rows[0].id;

          await client.query(
            `UPDATE public.profiles
             SET account_id = $1, account_role = 'owner', updated_at = now()
             WHERE user_id = $2`,
            [newPersonalAccountId, userId]
          );
        }

        await client.query(
          `UPDATE public.account_memberships
           SET is_active = false, updated_at = now()
           WHERE user_id = $1 AND account_id = $2`,
          [userId, ctx.accountId]
        ).catch(() => {});

        await client.query(
          `UPDATE public.workspace_employees
           SET is_active = false, updated_at = now()
           WHERE user_id = $1 AND account_id = $2`,
          [userId, ctx.accountId]
        ).catch(() => {});

        await client.query(
          `UPDATE public.user_sessions
           SET revoked_at = now()
           WHERE user_id = $1 AND account_id = $2 AND revoked_at IS NULL`,
          [userId, ctx.accountId]
        );

        return { status: 200 as const, newPersonalAccountId };
      }
    );

    if (result.status !== 200) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    return NextResponse.json({
      ok: true,
      newPersonalAccountId: result.newPersonalAccountId,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
