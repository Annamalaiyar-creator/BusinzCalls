import { NextResponse } from 'next/server';
import {
  requireSuperAdmin,
  toAdminErrorResponse,
  withPlatformAdminContext,
} from '@/lib/admin/auth';
import { checkDbHealth } from '@/lib/db/pool';

export async function GET() {
  try {
    await requireSuperAdmin({
      allowedRoles: ['super_admin', 'support_admin', 'billing_admin'],
    });

    const [health, metrics] = await Promise.all([
      checkDbHealth(),
      withPlatformAdminContext(async (client) => {
        const acctRes = await client.query<{
          total_companies: number;
          active_companies: number;
          trial_companies: number;
          expired_trials: number;
          suspended_companies: number;
        }>(`
          SELECT
            COUNT(*)::int AS total_companies,
            COUNT(*) FILTER (WHERE status = 'active')::int AS active_companies,
            COUNT(*) FILTER (
              WHERE status = 'trial' AND (trial_ends_at IS NULL OR trial_ends_at > now())
            )::int AS trial_companies,
            COUNT(*) FILTER (
              WHERE status = 'trial' AND trial_ends_at IS NOT NULL AND trial_ends_at <= now()
            )::int AS expired_trials,
            COUNT(*) FILTER (WHERE status = 'suspended')::int AS suspended_companies
          FROM public.accounts
        `);

        const userRes = await client.query<{ total_users: number }>(
          `SELECT COUNT(*)::int AS total_users FROM public.users`
        );

        const waRes = await client.query<{ connected_whatsapp_accounts: number }>(
          `SELECT COUNT(*)::int AS connected_whatsapp_accounts
           FROM public.whatsapp_config
           WHERE status = 'connected'`
        );

        const adminRes = await client.query<{ active_admins: number }>(
          `SELECT COUNT(*)::int AS active_admins
           FROM public.platform_admins
           WHERE is_active = true`
        );

        const auditRes = await client.query<{ recent_audits: number }>(
          `SELECT COUNT(*)::int AS recent_audits
           FROM public.platform_audit_logs
           WHERE created_at >= now() - interval '24 hours'`
        );

        return {
          ...(acctRes.rows[0] ?? {
            total_companies: 0,
            active_companies: 0,
            trial_companies: 0,
            expired_trials: 0,
            suspended_companies: 0,
          }),
          total_users: userRes.rows[0]?.total_users ?? 0,
          connected_whatsapp_accounts:
            waRes.rows[0]?.connected_whatsapp_accounts ?? 0,
          active_admins: adminRes.rows[0]?.active_admins ?? 0,
          recent_audits_24h: auditRes.rows[0]?.recent_audits ?? 0,
        };
      }),
    ]);

    return NextResponse.json({
      metrics: {
        totalCompanies: metrics.total_companies,
        activeCompanies: metrics.active_companies,
        trialCompanies: metrics.trial_companies,
        expiredTrials: metrics.expired_trials,
        suspendedCompanies: metrics.suspended_companies,
        totalUsers: metrics.total_users,
        connectedWhatsappAccounts: metrics.connected_whatsapp_accounts,
      },
      platformHealth: {
        status: health.ok ? 'healthy' : 'degraded',
        dbOk: health.ok,
        dbLatencyMs: health.latencyMs,
        activeAdmins: metrics.active_admins,
        recentAudits24h: metrics.recent_audits_24h,
      },
    });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
