import { NextResponse } from 'next/server';
import {
  recordPlatformAuditLog,
  requireSuperAdmin,
  toAdminErrorResponse,
  withPlatformAdminContext,
} from '@/lib/admin/auth';
import { verifyTotpCode } from '@/lib/admin/totp';
import { decrypt } from '@/lib/whatsapp/encryption';

export async function POST(request: Request) {
  try {
    const ctx = await requireSuperAdmin({
      allowPendingMfa: true,
      allowedRoles: ['super_admin', 'support_admin', 'billing_admin'],
    });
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
      }>(
        `SELECT mfa_secret_enc, mfa_enabled FROM public.platform_admins WHERE id = $1 LIMIT 1`,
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
    if (!verifyTotpCode(secret, code)) {
      return NextResponse.json({ error: 'Invalid MFA code' }, { status: 401 });
    }

    await withPlatformAdminContext(async (client) => {
      if (!row.mfa_enabled) {
        await client.query(
          `UPDATE public.platform_admins SET mfa_enabled = true, updated_at = now() WHERE id = $1`,
          [ctx.adminId]
        );
      }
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
