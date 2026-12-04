import { NextResponse } from 'next/server';
import { query } from '@/lib/db/pool';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { hashInviteToken } from '@/lib/auth/invitations';
import { hashPassword } from '@/lib/auth/password';
import {
  createNativeSession,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from '@/lib/auth/session';

export async function POST(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  const token = typeof body?.token === 'string' ? body.token.trim() : '';
  const emailInput = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : null;
  const password = typeof body?.password === 'string' ? body.password : '';
  const fullName = typeof body?.full_name === 'string' ? body.full_name.trim() : null;

  if (!token || password.length < 8) {
    return NextResponse.json(
      { error: 'Valid invitation token and password (min 8 chars) are required.' },
      { status: 400 }
    );
  }

  const tokenHash = hashInviteToken(token);
  const passwordHash = await hashPassword(password);

  const { rows } = await query<{
    status: number;
    error_message: string | null;
    user_id: string | null;
    account_id: string | null;
    role: string | null;
    email: string | null;
  }>(
    `SELECT status, error_message, user_id, account_id, role, email
     FROM public.redeem_invitation_new_user($1, $2, $3, $4)`,
    [tokenHash, emailInput, passwordHash, fullName]
  );

  const result = rows[0];
  if (!result || result.status !== 201 || !result.user_id || !result.account_id || !result.role || !result.email) {
    return NextResponse.json(
      { error: result?.error_message || 'Invalid or expired invitation.' },
      { status: result?.status ?? 500 }
    );
  }

  const session = await createNativeSession({
    userId: result.user_id,
    accountId: result.account_id,
    ipAddress: request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || null,
    userAgent: request.headers.get('user-agent'),
  });

  const res = NextResponse.json(
    {
      user: { id: result.user_id, email: result.email, fullName },
      accountId: result.account_id,
      role: result.role,
    },
    { status: 201 }
  );
  res.cookies.set(
    SESSION_COOKIE_NAME,
    session.cookieValue,
    sessionCookieOptions(session.expiresAt)
  );
  return res;
}
