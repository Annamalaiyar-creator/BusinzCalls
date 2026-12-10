import { NextResponse } from 'next/server';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { hashInviteToken } from '@/lib/auth/invitations';
import { hashPassword } from '@/lib/auth/password';
import { redeemInvitationForNewUser } from '@/lib/auth/redeem-invitation';
import {
  createNativeSession,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from '@/lib/auth/session';
import {
  checkRateLimit,
  getClientIp,
  rateLimitResponse,
} from '@/lib/rate-limit';

export async function POST(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const clientIp = getClientIp(request);
  const limit = checkRateLimit(`invite-redeem-new:${clientIp}`, {
    limit: 10,
    windowMs: 60_000,
  });
  if (!limit.success) return rateLimitResponse(limit);

  const body = await request.json().catch(() => null);
  const token = typeof body?.token === 'string' ? body.token.trim() : '';
  const emailInput = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  const fullName = typeof body?.full_name === 'string' ? body.full_name.trim() : null;

  if (!token || !emailInput || !emailInput.includes('@') || password.length < 8) {
    return NextResponse.json(
      { error: 'Valid invitation token, matching email, and password (min 8 chars) are required.' },
      { status: 400 }
    );
  }

  const tokenHash = hashInviteToken(token);
  const passwordHash = await hashPassword(password);

  const result = await redeemInvitationForNewUser({
    tokenHash,
    emailInput,
    passwordHash,
    fullName,
  });

  if (result.status !== 201 || !result.userId || !result.accountId || !result.role || !result.email) {
    return NextResponse.json(
      { error: result.errorMessage || 'Invalid or expired invitation.' },
      { status: result.status }
    );
  }

  const session = await createNativeSession({
    userId: result.userId,
    accountId: result.accountId,
    ipAddress: request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || null,
    userAgent: request.headers.get('user-agent'),
  });

  const res = NextResponse.json(
    {
      user: { id: result.userId, email: result.email, fullName },
      accountId: result.accountId,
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
