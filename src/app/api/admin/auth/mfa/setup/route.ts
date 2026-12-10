import { NextResponse } from 'next/server';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { verifyPassword } from '@/lib/auth/password';
import {
  checkPersistentRateLimit,
  getClientIp,
  rateLimitResponse,
} from '@/lib/rate-limit';
import {
  recordPlatformAuditLog,
  requireSuperAdmin,
  toAdminErrorResponse,
  withPlatformAdminContext,
} from '@/lib/admin/auth';
import {
  buildOtpAuthUri,
  generateQrDataUrl,
  generateTotpSecret,
} from '@/lib/admin/totp';
import { encrypt } from '@/lib/whatsapp/encryption';

const RECENT_AUTH_WINDOW_MS = 10 * 60 * 1000;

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
    const limit = await checkPersistentRateLimit(
      `admin-mfa-setup:${clientIp}:${ctx.adminId}`,
      { limit: 5, windowMs: 60_000 }
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      currentPassword?: unknown;
    } | null;

    if (ctx.mfaEnabled) {
      if (!ctx.mfaVerified) {
        return NextResponse.json(
          { error: 'Existing MFA verification is required before rotating MFA.' },
          { status: 403 }
        );
      }
      const sessionAgeMs = ctx.sessionCreatedAt
        ? Date.now() - new Date(ctx.sessionCreatedAt).getTime()
        : Number.POSITIVE_INFINITY;
      const currentPassword =
        typeof body?.currentPassword === 'string' ? body.currentPassword : '';
      if (!currentPassword && sessionAgeMs > RECENT_AUTH_WINDOW_MS) {
        return NextResponse.json(
          { error: 'Current password confirmation is required to rotate MFA.' },
          { status: 403 }
        );
      }
      if (currentPassword) {
        const hashRow = await withPlatformAdminContext(async (client) => {
          const r = await client.query<{ password_hash: string }>(
            `SELECT password_hash FROM public.platform_admins WHERE id = $1 LIMIT 1`,
            [ctx.adminId]
          );
          return r.rows[0] ?? null;
        });
        if (!hashRow || !(await verifyPassword(currentPassword, hashRow.password_hash))) {
          return NextResponse.json(
            { error: 'Invalid current password.' },
            { status: 401 }
          );
        }
      }
    }

    const secret = generateTotpSecret();
    const pendingEnc = encrypt(secret);
    const otpauthUri = buildOtpAuthUri({ email: ctx.email, secret });
    const qrDataUrl = await generateQrDataUrl(otpauthUri);

    await withPlatformAdminContext(async (client) => {
      await client.query(
        `UPDATE public.platform_admins
         SET mfa_pending_secret_enc = $2,
             mfa_pending_created_at = now(),
             updated_at = now()
         WHERE id = $1`,
        [ctx.adminId, pendingEnc]
      );
      await recordPlatformAuditLog({
        adminId: ctx.adminId,
        adminEmail: ctx.email,
        action: ctx.mfaEnabled
          ? 'admin.mfa_rotation_initiated'
          : 'admin.mfa_setup_initiated',
        targetType: 'platform_admin',
        targetId: ctx.adminId,
        ipAddress: clientIp,
        client,
      });
    });

    return NextResponse.json({
      mode: ctx.mfaEnabled ? 'rotate' : 'enroll',
      secret,
      otpauthUri,
      qrDataUrl,
    });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}

export async function DELETE(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const ctx = await requireSuperAdmin({
      allowPendingMfa: true,
      allowedRoles: ['super_admin', 'support_admin', 'billing_admin'],
    });
    const clientIp = getClientIp(request);

    await withPlatformAdminContext(async (client) => {
      await client.query(
        `UPDATE public.platform_admins
         SET mfa_pending_secret_enc = NULL,
             mfa_pending_created_at = NULL,
             updated_at = now()
         WHERE id = $1`,
        [ctx.adminId]
      );
      await recordPlatformAuditLog({
        adminId: ctx.adminId,
        adminEmail: ctx.email,
        action: 'admin.mfa_pending_cancelled',
        targetType: 'platform_admin',
        targetId: ctx.adminId,
        ipAddress: clientIp,
        client,
      });
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
