import { NextResponse } from 'next/server';
import {
  clearAdminSessionCookie,
  getActiveAdminSession,
  recordPlatformAuditLog,
  revokeAdminSession,
} from '@/lib/admin/auth';

export async function POST(request: Request) {
  const session = await getActiveAdminSession();
  if (session) {
    await revokeAdminSession(session.sessionId);
    await recordPlatformAuditLog({
      adminId: session.adminId,
      adminEmail: session.email,
      action: 'admin.logout',
      targetType: 'platform_admin',
      targetId: session.adminId,
      ipAddress:
        request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
    });
  }
  const res = NextResponse.json({ success: true });
  clearAdminSessionCookie(res);
  return res;
}
