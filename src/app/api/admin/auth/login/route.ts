import { NextResponse } from 'next/server';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { verifyPassword } from '@/lib/auth/password';
import {
  checkPersistentRateLimit,
  getClientIp,
  rateLimitResponse,
} from '@/lib/rate-limit';
import {
  createAdminSession,
  recordPlatformAuditLog,
  setAdminSessionCookie,
  withPlatformAdminContext,
} from '@/lib/admin/auth';

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const clientIp = getClientIp(request);
    const limit = await checkPersistentRateLimit(`admin-login:${clientIp}`, {
      limit: 10,
      windowMs: 60_000,
    });
    if (!limit.success) return rateLimitResponse(limit);
    const body = await request.json().catch(() => null);
    const email =
      typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body?.password === 'string' ? body.password : '';

    if (!email || !password) {
      return NextResponse.json(
        { error: 'Email and password are required' },
        { status: 400 }
      );
    }

    const ipAddress =
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null;
    const userAgent = request.headers.get('user-agent') ?? null;

    const admin = await withPlatformAdminContext(async (client) => {
      const res = await client.query<{
        id: string;
        email: string;
        full_name: string;
        password_hash: string;
        role: string;
        mfa_enabled: boolean;
        is_active: boolean;
      }>(
        `SELECT id, email, full_name, password_hash, role, mfa_enabled, is_active
         FROM public.platform_admins
         WHERE email = $1
         LIMIT 1`,
        [email]
      );
      return res.rows[0] ?? null;
    });

    if (!admin || !admin.is_active) {
      await recordPlatformAuditLog({
        adminEmail: email,
        action: 'admin.login_failed',
        ipAddress,
        details: { reason: 'not_found_or_inactive' },
      });
      return NextResponse.json(
        { error: 'Invalid Super Admin credentials' },
        { status: 401 }
      );
    }

    const valid = await verifyPassword(password, admin.password_hash);
    if (!valid) {
      await recordPlatformAuditLog({
        adminId: admin.id,
        adminEmail: admin.email,
        action: 'admin.login_failed',
        ipAddress,
        details: { reason: 'invalid_password' },
      });
      return NextResponse.json(
        { error: 'Invalid Super Admin credentials' },
        { status: 401 }
      );
    }

    const session = await createAdminSession({
      adminId: admin.id,
      mfaVerified: false,
      ipAddress,
      userAgent,
    });

    await withPlatformAdminContext(async (client) => {
      await client.query(
        `UPDATE public.platform_admins SET last_login_at = now() WHERE id = $1`,
        [admin.id]
      );
      await recordPlatformAuditLog({
        adminId: admin.id,
        adminEmail: admin.email,
        action: 'admin.login',
        targetType: 'platform_admin',
        targetId: admin.id,
        ipAddress,
        details: { mfaRequired: true, mfaSetupRequired: !admin.mfa_enabled },
        client,
      });
    });

    const response = NextResponse.json({
      admin: {
        id: admin.id,
        email: admin.email,
        fullName: admin.full_name,
        role: admin.role,
        mfaEnabled: admin.mfa_enabled,
      },
      mfaRequired: true,
      mfaSetupRequired: !admin.mfa_enabled,
    });
    setAdminSessionCookie(response, session.cookieValue, session.expiresAt);
    return response;
  } catch (err) {
    console.error('[POST /api/admin/auth/login] error:', err);
    return NextResponse.json({ error: 'Login failed' }, { status: 500 });
  }
}
