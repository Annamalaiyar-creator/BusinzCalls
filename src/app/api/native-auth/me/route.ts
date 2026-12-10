import { NextResponse } from 'next/server';
import { runWithTenantContext } from '@/lib/db/tenant-query';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { getActiveNativeSession } from '@/lib/auth/session';

export async function GET() {
  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { rows } = await runWithTenantContext(session.accountId, (q) =>
    q<{
      profile_id: string;
      full_name: string | null;
      email: string | null;
      avatar_url: string | null;
      role: string | null;
      beta_features: string[] | null;
      account_id: string;
      account_role: string;
      account_name: string;
      default_currency: string;
    }>(
      `SELECT
         p.id AS profile_id,
         p.full_name,
         COALESCE(p.email, u.email) AS email,
         p.avatar_url,
         p.role,
         p.beta_features,
         a.id AS account_id,
         m.role AS account_role,
         a.name AS account_name,
         a.default_currency
       FROM public.account_memberships m
       JOIN public.users u ON u.id = m.user_id
       JOIN public.profiles p ON p.user_id = u.id
       JOIN public.accounts a ON a.id = m.account_id
       WHERE m.user_id = $1 AND m.account_id = $2 AND m.is_active = true
       LIMIT 1`,
      [session.userId, session.accountId]
    )
  );

  const row = rows[0];

  return NextResponse.json({
    user: {
      id: session.userId,
      email: session.email,
      fullName: row?.full_name ?? session.fullName,
    },
    profile: row
      ? {
          id: row.profile_id,
          full_name: row.full_name,
          email: row.email ?? session.email,
          avatar_url: row.avatar_url,
          role: row.role,
          beta_features: row.beta_features ?? [],
          account_id: row.account_id,
          account_role: row.account_role,
        }
      : null,
    account: row
      ? {
          id: row.account_id,
          name: row.account_name,
          default_currency: row.default_currency || 'USD',
        }
      : null,
    accountId: session.accountId,
    role: session.role,
    sessionId: session.sessionId,
  });
}

export async function PATCH(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const updates: string[] = [];
  const params: unknown[] = [];

  if (typeof body?.full_name === 'string') {
    params.push(body.full_name.trim() || null);
    updates.push(`full_name = $${params.length}`);
  }
  if (body?.avatar_url === null || typeof body?.avatar_url === 'string') {
    params.push(body.avatar_url);
    updates.push(`avatar_url = $${params.length}`);
  }

  if (updates.length === 0) {
    return NextResponse.json({ error: 'No fields to update.' }, { status: 400 });
  }

  params.push(session.userId, session.accountId);
  await runWithTenantContext(session.accountId, (q) =>
    q(
      `UPDATE public.profiles
       SET ${updates.join(', ')}, updated_at = now()
       WHERE user_id = $${params.length - 1} AND account_id = $${params.length}`,
      params
    )
  );

  return NextResponse.json({ success: true });
}
