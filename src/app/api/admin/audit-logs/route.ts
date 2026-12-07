import { NextResponse } from 'next/server';
import {
  requireSuperAdmin,
  toAdminErrorResponse,
  withPlatformAdminContext,
} from '@/lib/admin/auth';

export async function GET() {
  try {
    await requireSuperAdmin({
      allowedRoles: ['super_admin', 'support_admin', 'billing_admin'],
    });

    const logs = await withPlatformAdminContext(async (client) => {
      const res = await client.query<{
        id: string;
        admin_id: string | null;
        admin_email: string | null;
        action: string;
        target_type: string | null;
        target_id: string | null;
        ip_address: string | null;
        details: Record<string, unknown>;
        created_at: string;
      }>(`
        SELECT id, admin_id, admin_email, action, target_type, target_id,
               ip_address, details, created_at::text
        FROM public.platform_audit_logs
        ORDER BY created_at DESC
        LIMIT 100
      `);
      return res.rows;
    });

    return NextResponse.json({ logs });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
