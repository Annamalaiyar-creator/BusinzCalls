import { NextResponse } from 'next/server';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { createPasswordReset } from '@/lib/auth/session';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export async function POST(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  const limit = checkRateLimit(`native-forgot:${ip}`, {
    limit: 5,
    windowMs: 60_000,
  });
  if (!limit.success) return rateLimitResponse(limit);

  const body = await request.json().catch(() => null);
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!email) {
    return NextResponse.json({ error: 'Email is required.' }, { status: 400 });
  }

  // Always return generic 200 to prevent email enumeration; never return or log raw token.
  await createPasswordReset(email);
  return NextResponse.json({
    success: true,
    message: 'If an account exists for that email, a password reset link has been issued.',
  });
}
