import { NextResponse } from 'next/server';
import {
  recordPlatformAuditLog,
  requireSuperAdmin,
  toAdminErrorResponse,
  withPlatformAdminContext,
} from '@/lib/admin/auth';
import { buildOtpAuthUri, generateTotpSecret } from '@/lib/admin/totp';
import { encrypt } from '@/lib/whatsapp/encryption';

export async function POST(request: Request) {
  try {
    const ctx = await requireSuperAdmin({
      allowedRoles: ['super_admin', 'support_admin', 'billing_admin'],
    });
    const secret = generateTotpSecret();
    const secretEnc = encrypt(secret);

    await withPlatformAdminContext(async (client) => {
      await client.query(
        `UPDATE public.platform_admins
         SET mfa_secret_enc = $2, updated_at = now()
         WHERE id = $1`,
        [ctx.adminId, secretEnc]
      );
      await recordPlatformAuditLog({
        adminId: ctx.adminId,
        adminEmail: ctx.email,
        action: 'admin.mfa_setup_initiated',
        targetType: 'platform_admin',
        targetId: ctx.adminId,
        ipAddress:
          request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
        client,
      });
    });

    return NextResponse.json({
      secret,
      otpauthUri: buildOtpAuthUri({ email: ctx.email, secret }),
    });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
