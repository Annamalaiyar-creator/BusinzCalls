import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { getDb, getPool, schema } from '@/lib/db';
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

  const db = getDb();
  const existing = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, email))
    .limit(1);

  if (existing.length > 0) {
    return NextResponse.json(
      { error: 'An account with this email already exists.' },
      { status: 409 }
    );
  }

  const passwordHash = await hashPassword(password);
  const client = await getPool().connect();

  let userId: string;
  let accountId: string;
  try {
    await client.query('BEGIN');
    const accRes = await client.query<{ id: string }>(
      'INSERT INTO public.accounts (name) VALUES ($1) RETURNING id',
      [companyName]
    );
    accountId = accRes.rows[0].id;

    const userRes = await client.query<{ id: string }>(
      'INSERT INTO public.users (email, password_hash) VALUES ($1, $2) RETURNING id',
      [email, passwordHash]
    );
    userId = userRes.rows[0].id;

    await client.query(
      `INSERT INTO public.profiles (user_id, account_id, account_role, full_name)
       VALUES ($1, $2, 'owner', $3)`,
      [userId, accountId, fullName]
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
