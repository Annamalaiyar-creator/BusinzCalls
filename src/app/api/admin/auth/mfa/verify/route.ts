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
  generateRecoveryCodes,
  verifyTotpCodeWithStep,
} from '@/lib/admin/totp';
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
    const limit = await checkPersistentRateLimit(
      `admin-mfa:${clientIp}:${ctx.adminId}`,
      { limit: 5, windowMs: 60_000 }
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      code?: unknown;
      mode?: unknown;
    } | null;
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    const requestedMode =
      body?.mode === 'enroll' || body?.mode === 'rotate' || body?.mode === 'verify'
        ? body.mode
        : null;

    if (!code) {
      return NextResponse.json(
        { error: '6-digit MFA code is required' },
        { status: 400 }
      );
    }

    const result = await withPlatformAdminContext(async (client) => {
      const res = await client.query<{
        mfa_secret_enc: string | null;
        mfa_pending_secret_enc: string | null;
        mfa_enabled: boolean;
        mfa_last_used_step: string | null;
      }>(
        `SELECT mfa_secret_enc, mfa_pending_secret_enc, mfa_enabled, mfa_last_used_step::text
         FROM public.platform_admins
         WHERE id = $1
         LIMIT 1
         FOR UPDATE`,
        [ctx.adminId]
      );
      const row = res.rows[0];
      if (!row) {
        return { ok: false as const, status: 404, error: 'Admin account not found' };
      }

      const activatingPending =
        requestedMode === 'enroll' ||
        requestedMode === 'rotate' ||
        (!row.mfa_enabled && Boolean(row.mfa_pending_secret_enc));

      const targetEnc = activatingPending
        ? row.mfa_pending_secret_enc
        : row.mfa_secret_enc;

      if (!targetEnc) {
        return {
          ok: false as const,
          status: 400,
          error: activatingPending
            ? 'No pending MFA setup found. Please initiate MFA setup first.'
            : 'MFA has not been initialized for this admin.',
        };
      }

      const secret = decrypt(targetEnc);
      const totp = verifyTotpCodeWithStep(secret, code);
      if (!totp.valid || totp.step === null) {
        return { ok: false as const, status: 401, error: 'Invalid MFA code' };
      }

      // Atomic TOTP replay prevention (only for active secret verification; pending secret is newly generated)
      if (!activatingPending) {
        const atomicUpd = await client.query<{ id: string }>(
          `UPDATE public.platform_admins
           SET mfa_last_used_step = $2,
               updated_at = now()
           WHERE id = $1
             AND (mfa_last_used_step IS NULL OR mfa_last_used_step < $2)
           RETURNING id`,
          [ctx.adminId, totp.step]
        );
        if (atomicUpd.rows.length === 0) {
          return {
            ok: false as const,
            status: 401,
            error: 'MFA code already used. Please wait for the next code.',
          };
        }
      } else {
        const recovery = generateRecoveryCodes(8);
        await client.query(
          `UPDATE public.platform_admins
           SET mfa_secret_enc = $2,
               mfa_pending_secret_enc = NULL,
               mfa_pending_created_at = NULL,
               mfa_enabled = true,
               mfa_last_used_step = $3,
               mfa_recovery_codes_hashes = $4::jsonb,
               updated_at = now()
           WHERE id = $1`,
          [
            ctx.adminId,
            row.mfa_pending_secret_enc,
            totp.step,
            JSON.stringify(recovery.storedHashes),
          ]
        );

        // Revoke other active sessions on MFA rotation
        if (row.mfa_enabled) {
          await client.query(
            `UPDATE public.platform_admin_sessions
             SET revoked_at = now()
             WHERE admin_id = $1 AND id <> $2 AND revoked_at IS NULL`,
            [ctx.adminId, ctx.sessionId]
          );
        }

        await client.query(
          `UPDATE public.platform_admin_sessions SET mfa_verified = true WHERE id = $1`,
          [ctx.sessionId]
        );
        await recordPlatformAuditLog({
          adminId: ctx.adminId,
          adminEmail: ctx.email,
          action: row.mfa_enabled ? 'admin.mfa_rotated' : 'admin.mfa_enrolled',
          targetType: 'platform_admin',
          targetId: ctx.adminId,
          ipAddress: clientIp,
          client,
        });

        return {
          ok: true as const,
          recoveryCodes: recovery.plaintextCodes,
          rotated: row.mfa_enabled,
        };
      }

      await client.query(
        `UPDATE public.platform_admin_sessions SET mfa_verified = true WHERE id = $1`,
        [ctx.sessionId]
      );
      await recordPlatformAuditLog({
        adminId: ctx.adminId,
        adminEmail: ctx.email,
        action: 'admin.mfa_verified',
        targetType: 'platform_admin',
        targetId: ctx.adminId,
        ipAddress: clientIp,
        client,
      });

      return { ok: true as const, recoveryCodes: null, rotated: false };
    });

    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    return NextResponse.json({
      ok: true,
      ...(result.recoveryCodes ? { recoveryCodes: result.recoveryCodes } : {}),
      rotated: result.rotated,
    });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
