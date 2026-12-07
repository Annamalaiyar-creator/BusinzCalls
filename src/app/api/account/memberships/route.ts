import { NextResponse } from 'next/server';
import { getActiveNativeSession } from '@/lib/auth/session';
import { query } from '@/lib/db/pool';

export async function GET() {
  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const res = await query<{
    account_id: string;
    account_name: string;
    role: string;
    status: string;
  }>(
    `SELECT m.account_id::text,
            a.name AS account_name,
            m.role,
            a.status
     FROM public.account_memberships m
     JOIN public.accounts a ON a.id = m.account_id
     WHERE m.user_id = $1
       AND m.is_active = true
       AND COALESCE(a.status, 'active') NOT IN ('suspended', 'cancelled')
     ORDER BY a.created_at ASC`,
    [session.userId]
  );

  return NextResponse.json({
    activeAccountId: session.accountId,
    memberships: res.rows,
  });
}
