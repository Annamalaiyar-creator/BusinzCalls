import { NextResponse } from 'next/server';
import { runServiceQuery } from '@/lib/db/tenant-query';
import { hashPassword } from '@/lib/auth/password';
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
  const limit = checkRateLimit(`native-signup:${ip}`, {
    limit: 10,
    windowMs: 60_000,
  });
  if (!limit.success) return rateLimitResponse(limit);

  const body = await request.json().catch(() => null);
  if (body?.invite || body?.inviteToken || body?.token) {
    return NextResponse.json(
      { error: 'Invited users must register via the invitation redemption endpoint.' },
      { status: 400 }
    );
  }
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  const fullName = typeof body?.full_name === 'string' ? body.full_name.trim() : null;
  const companyName =
    typeof body?.company_name === 'string' && body.company_name.trim()
      ? body.company_name.trim()
      : fullName || email.split('@')[0] || 'Workspace';

  if (!email || !email.includes('@')) {
    return NextResponse.json({ error: 'Valid email is required.' }, { status: 400 });
  }
  if (password.length < 8) {
    return NextResponse.json(
      { error: 'Password must be at least 8 characters.' },
      { status: 400 }
    );
  }

  const passwordHash = await hashPassword(password);

  let userId: string;
  let accountId: string;
  try {
    const res = await runServiceQuery<{ user_id: string; account_id: string }>(
      'auth',
      `SELECT * FROM public.create_workspace_signup($1, $2, $3, $4)`,
      [email, passwordHash, fullName, companyName]
    );
    userId = res.rows[0].user_id;
    accountId = res.rows[0].account_id;
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code === '23505') {
      return NextResponse.json(
        { error: 'An account with this email already exists.' },
        { status: 409 }
      );
    }
    throw err;
  }

  const session = await createNativeSession({
    userId,
    accountId,
    ipAddress: ip,
    userAgent: request.headers.get('user-agent'),
  });

  const res = NextResponse.json(
    {
      user: { id: userId, email, fullName },
      accountId,
      role: 'owner',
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
