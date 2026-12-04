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
    return NextResponse.json({
      account: ctx.account,
      role: ctx.role,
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
    } | null;
    const rawName = body?.name;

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

    let data: { id: string; name: string } | undefined;
    try {
      const res = await query<{ id: string; name: string }>(
        `UPDATE public.accounts
         SET name = $1, updated_at = now()
         WHERE id = $2
         RETURNING id, name`,
        [name, ctx.accountId]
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
