import { NextResponse } from 'next/server';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  checkRateLimit,
  getClientIp,
  rateLimitResponse,
} from '@/lib/rate-limit';
import {
  recordPlatformAuditLog,
  requireSuperAdmin,
  toAdminErrorResponse,
  withPlatformAdminContext,
} from '@/lib/admin/auth';
import { verifyTotpCodeWithStep } from '@/lib/admin/totp';
import { decrypt } from '@/lib/whatsapp/encryption';

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const ctx = await requireSuperAdmin({
      allowPendingMfa: true,
      allowedRoles: ['super_admin', 'support_admin', 'billing_admin'],
    });
    const clientIp = getClientIp(request);
    const limit = checkRateLimit(`admin-mfa:${clientIp}:${ctx.adminId}`, {
      limit: 5,
      windowMs: 60_000,
    });
    if (!limit.success) return rateLimitResponse(limit);
    const body = await request.json().catch(() => null);
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!code) {
      return NextResponse.json(
        { error: '6-digit MFA code is required' },
        { status: 400 }
      );
    }

    const row = await withPlatformAdminContext(async (client) => {
      const res = await client.query<{
        mfa_secret_enc: string | null;
        mfa_enabled: boolean;
        mfa_last_used_step: string | null;
      }>(
        `SELECT mfa_secret_enc, mfa_enabled, mfa_last_used_step::text
         FROM public.platform_admins WHERE id = $1 LIMIT 1`,
        [ctx.adminId]
      );
      return res.rows[0] ?? null;
    });

    if (!row?.mfa_secret_enc) {
      return NextResponse.json(
        { error: 'MFA has not been initialized for this admin' },
        { status: 400 }
      );
    }

    const secret = decrypt(row.mfa_secret_enc);
    const totp = verifyTotpCodeWithStep(secret, code);
    if (!totp.valid || totp.step === null) {
      return NextResponse.json({ error: 'Invalid MFA code' }, { status: 401 });
    }

    if (
      row.mfa_last_used_step !== null &&
      totp.step <= Number(row.mfa_last_used_step)
    ) {
      return NextResponse.json(
        { error: 'MFA code already used. Please wait for the next code.' },
        { status: 401 }
      );
    }

    await withPlatformAdminContext(async (client) => {
      await client.query(
        `UPDATE public.platform_admins
         SET mfa_enabled = true,
             mfa_last_used_step = $2,
             updated_at = now()
         WHERE id = $1`,
        [ctx.adminId, totp.step]
      );
      await client.query(
        `UPDATE public.platform_admin_sessions SET mfa_verified = true WHERE id = $1`,
        [ctx.sessionId]
      );
      await recordPlatformAuditLog({
        adminId: ctx.adminId,
        adminEmail: ctx.email,
        action: row.mfa_enabled ? 'admin.mfa_verified' : 'admin.mfa_enabled',
        targetType: 'platform_admin',
        targetId: ctx.adminId,
        ipAddress:
          request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
        client,
      });
    });

    return NextResponse.json({ success: true, mfaVerified: true });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
