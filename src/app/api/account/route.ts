// ============================================================
// /api/account
//
//   GET   — current caller's account + role. Any member.
//   PATCH — rename the account.                  Admin+.
//
// Why both verbs share a route file
//   They speak about the same singular resource (the caller's
//   account) and reuse the same `requireRole` plumbing. Splitting
//   them across files would duplicate the `account_id` lookup
//   without buying anything.
// ============================================================

import { NextResponse } from 'next/server';

import {
  requireRole,
  getCurrentAccount,
  toErrorResponse,
} from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    return await runWithTenantScopeSafe({ accountId: ctx.accountId, userId: ctx.userId }, async () => {
      const { rows } = await query<{
        reply_target_minutes: number;
        default_currency: string;
      }>(
        `SELECT reply_target_minutes, default_currency
         FROM public.accounts
         WHERE id = $1
         LIMIT 1`,
        [ctx.accountId]
      );
      return NextResponse.json({
        account: {
          ...ctx.account,
          reply_target_minutes: rows[0]?.reply_target_minutes ?? 5,
          default_currency: rows[0]?.default_currency ?? 'USD',
        },
        role: ctx.role,
      });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

const MAX_NAME_LEN = 80;

export async function PATCH(request: Request) {
  try {
    const ctx = await requireRole('admin');

    // Per-user limit on admin-class mutations. Bounds accidental
    // abuse (script run in a loop) and a compromised admin session
    // spamming renames. Each admin endpoint keys its own bucket so
    // one route doesn't starve another.
    const limit = checkRateLimit(
      `admin:rename:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      name?: unknown;
      default_currency?: unknown;
      reply_target_minutes?: unknown;
    } | null;

    const updates: string[] = [];
    const params: unknown[] = [];

    if (body?.default_currency !== undefined) {
      if (typeof body.default_currency !== 'string' || !/^[A-Z]{3}$/.test(body.default_currency)) {
        return NextResponse.json({ error: 'Invalid currency code' }, { status: 400 });
      }
      params.push(body.default_currency);
      updates.push(`default_currency = $${params.length}`);
    }

    if (body?.reply_target_minutes !== undefined) {
      const mins = Number(body.reply_target_minutes);
      if (!Number.isInteger(mins) || mins < 1 || mins > 1440) {
        return NextResponse.json({ error: 'Invalid reply target minutes' }, { status: 400 });
      }
      params.push(mins);
      updates.push(`reply_target_minutes = $${params.length}`);
    }

    if (body?.name !== undefined) {
      const rawName = body.name;
      if (typeof rawName !== 'string') {
        return NextResponse.json(
          { error: t('account.nameMustBeString') },
          { status: 400 }
        );
      }
      const name = rawName.trim();
      if (name.length === 0) {
        return NextResponse.json(
          { error: t('account.nameEmpty') },
          { status: 400 }
        );
      }
      if (name.length > MAX_NAME_LEN) {
        return NextResponse.json(
          { error: t('account.nameTooLong', { max: MAX_NAME_LEN }) },
          { status: 400 }
        );
      }
      params.push(name);
      updates.push(`name = $${params.length}`);
    }

    if (updates.length === 0) {
      return NextResponse.json({ error: 'No fields to update' }, { status: 400 });
    }

    params.push(ctx.accountId);
    let data: { id: string; name: string } | undefined;
    try {
      const res = await query<{ id: string; name: string }>(
        `UPDATE public.accounts
         SET ${updates.join(', ')}, updated_at = now()
         WHERE id = $${params.length}
         RETURNING id, name`,
        params
      );
      data = res.rows[0];
    } catch (error) {
      console.error('[PATCH /api/account] update error:', error);
      return NextResponse.json(
        { error: t('account.updateFailed') },
        { status: 500 }
      );
    }

    if (!data) {
      return NextResponse.json(
        { error: t('account.updateFailed') },
        { status: 500 }
      );
    }

    return NextResponse.json({ account: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}
