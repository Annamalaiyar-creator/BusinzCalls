import { NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { verifyPassword } from '@/lib/auth/password';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  createNativeSession,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from '@/lib/auth/session';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export async function POST(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  const limit = checkRateLimit(`native-login:${ip}`, {
    limit: 15,
    windowMs: 60_000,
  });
  if (!limit.success) return rateLimitResponse(limit);

  const body = await request.json().catch(() => null);
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body?.password === 'string' ? body.password : '';

  if (!email || !password) {
    return NextResponse.json(
      { error: 'Email and password are required.' },
      { status: 400 }
    );
  }

  const res = await query<{
    id: string;
    email: string;
    password_hash: string;
    account_id: string;
    account_role: string;
    full_name: string | null;
  }>(
    `SELECT u.id, u.email, u.password_hash, p.account_id, p.account_role, p.full_name
     FROM public.users u
     JOIN public.profiles p ON p.user_id = u.id
     WHERE u.email = $1
     LIMIT 1`,
    [email]
  );

  const row = res.rows[0];
  if (!row || !(await verifyPassword(password, row.password_hash))) {
    return NextResponse.json(
      { error: 'Invalid email or password.' },
      { status: 401 }
    );
  }

  const session = await createNativeSession({
    userId: row.id,
    accountId: row.account_id,
    ipAddress: ip,
    userAgent: request.headers.get('user-agent'),
  });

  const response = NextResponse.json({
    user: { id: row.id, email: row.email, fullName: row.full_name },
    accountId: row.account_id,
    role: row.account_role,
  });
  response.cookies.set(
    SESSION_COOKIE_NAME,
    session.cookieValue,
    sessionCookieOptions(session.expiresAt)
  );
  return response;
}
