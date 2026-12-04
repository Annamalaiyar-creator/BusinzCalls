import { NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getActiveNativeSession } from '@/lib/auth/session';

export async function GET() {
  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { rows } = await query<{ id: string }>(
    `SELECT id
     FROM public.conversations
     WHERE account_id = $1 AND unread_count > 0`,
    [session.accountId]
  );

  return NextResponse.json({
    ids: rows.map((r) => r.id),
    count: rows.length,
  });
}
