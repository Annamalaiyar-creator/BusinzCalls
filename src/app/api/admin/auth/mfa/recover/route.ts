import { NextResponse } from 'next/server';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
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
  verifyRecoveryCode,
  type StoredRecoveryCode,
} from '@/lib/admin/totp';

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
      `admin-mfa-recover:${clientIp}:${ctx.adminId}`,
      { limit: 5, windowMs: 300_000 }
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      recoveryCode?: unknown;
    } | null;
    const supplied =
      typeof body?.recoveryCode === 'string' ? body.recoveryCode.trim() : '';
    if (!supplied) {
      return NextResponse.json(
        { error: 'Recovery code is required.' },
        { status: 400 }
      );
    }

    const outcome = await withPlatformAdminContext(async (client) => {
      const res = await client.query<{
        mfa_enabled: boolean;
        mfa_recovery_codes_hashes: StoredRecoveryCode[] | null;
      }>(
        `SELECT mfa_enabled, mfa_recovery_codes_hashes
         FROM public.platform_admins
         WHERE id = $1
         LIMIT 1
         FOR UPDATE`,
        [ctx.adminId]
      );
      const row = res.rows[0];
      if (!row || !row.mfa_enabled) {
        return { ok: false as const, status: 400, error: 'MFA is not enabled.' };
      }

      const codes = Array.isArray(row.mfa_recovery_codes_hashes)
        ? [...row.mfa_recovery_codes_hashes]
        : [];
      const matchedIdx = verifyRecoveryCode(supplied, codes);
      if (matchedIdx < 0) {
        await recordPlatformAuditLog({
          adminId: ctx.adminId,
          adminEmail: ctx.email,
          action: 'admin.mfa_recovery_failed',
          targetType: 'platform_admin',
          targetId: ctx.adminId,
          ipAddress: clientIp,
          client,
        });
        return {
          ok: false as const,
          status: 401,
          error: 'Invalid or already used recovery code.',
        };
      }

      codes[matchedIdx] = {
        ...codes[matchedIdx],
        used_at: new Date().toISOString(),
      };

      await client.query(
        `UPDATE public.platform_admins
         SET mfa_recovery_codes_hashes = $2::jsonb,
             updated_at = now()
         WHERE id = $1`,
        [ctx.adminId, JSON.stringify(codes)]
      );

      await client.query(
        `UPDATE public.platform_admin_sessions SET mfa_verified = true WHERE id = $1`,
        [ctx.sessionId]
      );

      // Revoke other active sessions for safety on recovery login
      await client.query(
        `UPDATE public.platform_admin_sessions
         SET revoked_at = now()
         WHERE admin_id = $1 AND id <> $2 AND revoked_at IS NULL`,
        [ctx.adminId, ctx.sessionId]
      );

      const remainingCodes = codes.filter((c) => !c.used_at).length;

      await recordPlatformAuditLog({
        adminId: ctx.adminId,
        adminEmail: ctx.email,
        action: 'admin.mfa_recovered',
        targetType: 'platform_admin',
        targetId: ctx.adminId,
        ipAddress: clientIp,
        details: { remainingCodes },
        client,
      });

      return { ok: true as const, remainingCodes };
    });

    if (!outcome.ok) {
      return NextResponse.json(
        { error: outcome.error },
        { status: outcome.status }
      );
    }

    return NextResponse.json({
      ok: true,
      remainingRecoveryCodes: outcome.remainingCodes,
    });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
