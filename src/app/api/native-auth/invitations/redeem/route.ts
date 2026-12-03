import { NextResponse } from 'next/server';
import { getPool } from '@/lib/db';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { hashPassword } from '@/lib/auth/password';
import {
  createNativeSession,
  hashToken,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from '@/lib/auth/session';

export async function POST(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  const token = typeof body?.token === 'string' ? body.token.trim() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  const fullName = typeof body?.full_name === 'string' ? body.full_name.trim() : null;

  if (!token || password.length < 8) {
    return NextResponse.json(
      { error: 'Valid invitation token and password (min 8 chars) are required.' },
      { status: 400 }
    );
  }

  const tokenHash = hashToken(token);
  const passwordHash = await hashPassword(password);
  const client = await getPool().connect();

  let userId: string;
  let accountId: string;
  let role: string;
  let email: string;

  try {
    await client.query('BEGIN');
    const invRes = await client.query<{
      id: string;
      account_id: string;
      email: string;
      role: string;
    }>(
      `SELECT id, account_id, email, role
       FROM public.account_invitations
       WHERE token_hash = $1
         AND accepted_at IS NULL
         AND expires_at > now()
       FOR UPDATE`,
      [tokenHash]
    );

    const inv = invRes.rows[0];
    if (!inv) {
      await client.query('ROLLBACK');
      return NextResponse.json(
        { error: 'Invalid or expired invitation.' },
        { status: 404 }
      );
    }

    accountId = inv.account_id;
    role = inv.role;
    email = inv.email;

    const existingUser = await client.query<{ id: string }>(
      'SELECT id FROM public.users WHERE email = $1',
      [email]
    );
    if (existingUser.rows.length > 0) {
      await client.query('ROLLBACK');
      return NextResponse.json(
        { error: 'User with this email already exists.' },
        { status: 409 }
      );
    }

    const userRes = await client.query<{ id: string }>(
      `INSERT INTO public.users (email, password_hash, email_verified_at)
       VALUES ($1, $2, now())
       RETURNING id`,
      [email, passwordHash]
    );
    userId = userRes.rows[0].id;

    await client.query(
      `INSERT INTO public.profiles (user_id, account_id, account_role, full_name)
       VALUES ($1, $2, $3, $4)`,
      [userId, accountId, role, fullName]
    );

    await client.query(
      'UPDATE public.account_invitations SET accepted_at = now() WHERE id = $1',
      [inv.id]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const session = await createNativeSession({
    userId,
    accountId,
    ipAddress: request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || null,
    userAgent: request.headers.get('user-agent'),
  });

  const res = NextResponse.json(
    { user: { id: userId, email, fullName }, accountId, role },
    { status: 201 }
  );
  res.cookies.set(
    SESSION_COOKIE_NAME,
    session.cookieValue,
    sessionCookieOptions(session.expiresAt)
  );
  return res;
}
