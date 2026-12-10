import { NextResponse } from 'next/server';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { hashPassword } from '@/lib/auth/password';
import { consumePasswordReset, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import {
  checkPersistentRateLimit,
  getClientIp,
  rateLimitResponse,
} from '@/lib/rate-limit';

export async function POST(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const ip = getClientIp(request);
  const limit = await checkPersistentRateLimit(`native-reset:${ip}`, {
    limit: 10,
    windowMs: 60_000,
  });
  if (!limit.success) return rateLimitResponse(limit);

  const body = await request.json().catch(() => null);
  const token = typeof body?.token === 'string' ? body.token.trim() : '';
  const password = typeof body?.password === 'string' ? body.password : '';

  if (!token) {
    return NextResponse.json({ error: 'Reset token is required.' }, { status: 400 });
  }
  if (password.length < 8) {
    return NextResponse.json(
      { error: 'Password must be at least 8 characters.' },
      { status: 400 }
    );
  }

  const passwordHash = await hashPassword(password);
  const ok = await consumePasswordReset(token, passwordHash);
  if (!ok) {
    return NextResponse.json(
      { error: 'Invalid or expired reset token.' },
      { status: 400 }
    );
  }

  const res = NextResponse.json({ success: true });
  res.cookies.delete(SESSION_COOKIE_NAME);
  return res;
}
