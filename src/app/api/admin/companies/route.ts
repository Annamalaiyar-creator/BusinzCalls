import { NextResponse } from 'next/server';
import {
  recordPlatformAuditLog,
  requireSuperAdmin,
  toAdminErrorResponse,
  withPlatformAdminContext,
} from '@/lib/admin/auth';

export async function GET() {
  try {
    const admin = await requireSuperAdmin({
      allowedRoles: ['super_admin', 'support_admin', 'billing_admin'],
    });

    const companies = await withPlatformAdminContext(async (client) => {
      // Strictly aggregate/metadata columns — NEVER expose customer conversations,
      // messages, encryption keys, or Meta access tokens.
      const res = await client.query<{
        id: string;
        name: string;
        default_currency: string;
        status: string;
        trial_ends_at: string | null;
        created_at: string;
        user_count: number;
        connected_whatsapp_count: number;
      }>(`
        SELECT
          a.id,
          a.name,
          a.default_currency,
          a.status,
          a.trial_ends_at::text,
          a.created_at::text,
          (SELECT COUNT(*)::int FROM public.profiles p WHERE p.account_id = a.id) AS user_count,
          (SELECT COUNT(*)::int FROM public.whatsapp_config wc WHERE wc.account_id = a.id AND wc.status = 'connected') AS connected_whatsapp_count
        FROM public.accounts a
        ORDER BY a.created_at DESC
        LIMIT 100
      `);

      await recordPlatformAuditLog({
        adminId: admin.adminId,
        adminEmail: admin.email,
        action: 'admin.companies_viewed',
        targetType: 'platform',
        details: { count: res.rows.length },
        client,
      });

      return res.rows;
    });

    return NextResponse.json({ companies });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
