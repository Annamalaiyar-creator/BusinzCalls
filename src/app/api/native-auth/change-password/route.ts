import { NextResponse } from 'next/server';
import { withServiceTransaction } from '@/lib/db/pool';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { hashPassword, verifyPassword } from '@/lib/auth/password';
import { getActiveNativeSession } from '@/lib/auth/session';

export async function POST(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const currentPassword =
    typeof body?.currentPassword === 'string' ? body.currentPassword : '';
  const newPassword =
    typeof body?.newPassword === 'string' ? body.newPassword : '';

  if (!currentPassword || newPassword.length < 8) {
    return NextResponse.json(
      { error: 'Current password and a new password of at least 8 characters are required.' },
      { status: 400 }
    );
  }

  const { rows } = await withServiceTransaction(
    'auth',
    (client) =>
      client.query<{ password_hash: string }>(
        'SELECT password_hash FROM public.users WHERE id = $1 LIMIT 1',
        [session.userId]
      ),
    { accountId: session.accountId, userId: session.userId }
  );
  const userRow = rows[0];
  if (!userRow || !(await verifyPassword(currentPassword, userRow.password_hash))) {
    return NextResponse.json(
      { error: 'Current password is incorrect.' },
      { status: 400 }
    );
  }

  const nextHash = await hashPassword(newPassword);
  await withServiceTransaction(
    'auth',
    (client) =>
      client.query(
        'UPDATE public.users SET password_hash = $1, updated_at = now() WHERE id = $2',
        [nextHash, session.userId]
      ),
    { accountId: session.accountId, userId: session.userId }
  );

  return NextResponse.json({ success: true });
}
