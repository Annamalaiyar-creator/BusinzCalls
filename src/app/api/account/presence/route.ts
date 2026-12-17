import { NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { runWithTenantScope } from '@/lib/db/pool';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { getActiveNativeSession } from '@/lib/auth/session';

export async function GET() {
  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { rows } = await runWithTenantScope(
    { accountId: session.accountId, userId: session.userId },
    () =>
      query<{
        user_id: string;
        status: 'online' | 'away';
        last_seen_at: string;
      }>(
        `SELECT user_id, status, last_seen_at
         FROM public.member_presence
         WHERE account_id = $1`,
        [session.accountId]
      )
  );

  return NextResponse.json({ rows });
}

export async function POST(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const status = body?.status === 'away' ? 'away' : 'online';

  await runWithTenantScope(
    { accountId: session.accountId, userId: session.userId },
    () =>
      query(
        `INSERT INTO public.member_presence (user_id, account_id, status, last_seen_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (user_id)
         DO UPDATE SET account_id = EXCLUDED.account_id, status = EXCLUDED.status, last_seen_at = now()`,
        [session.userId, session.accountId, status]
      )
  );

  return NextResponse.json({ success: true, status });
}
