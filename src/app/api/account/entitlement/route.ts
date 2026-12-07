import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { query } from '@/lib/db/pool';
import { getCompanyEntitlement } from '@/lib/entitlements/service';

export async function GET() {
  try {
    const ctx = await getCurrentAccount({ allowBlockedRenewal: true });
    const entitlement = await getCompanyEntitlement(ctx.accountId);
    if (!entitlement) {
      return NextResponse.json({ error: 'Workspace not found' }, { status: 404 });
    }

    const canManageBilling = ctx.role === 'owner' || ctx.role === 'admin';

    const usageRes = await query<{
      employee_count: string;
      whatsapp_count: string;
      ai_agent_count: string;
    }>(
      `SELECT
         (SELECT count(*) FROM public.workspace_employees WHERE account_id = $1)::text AS employee_count,
         (SELECT count(*) FROM public.whatsapp_config WHERE account_id = $1 AND status = 'connected')::text AS whatsapp_count,
         (SELECT count(*) FROM public.ai_agents WHERE account_id = $1 AND is_active = true)::text AS ai_agent_count`,
      [ctx.accountId]
    );

    const usage = {
      employees: Number(usageRes.rows[0]?.employee_count ?? 0),
      whatsappAccounts: Number(usageRes.rows[0]?.whatsapp_count ?? 0),
      aiAgents: Number(usageRes.rows[0]?.ai_agent_count ?? 0),
    };

    if (!canManageBilling) {
      // Employees see only operational access status without billing details
      return NextResponse.json({
        role: ctx.role,
        canManageBilling: false,
        entitlement: {
          companyName: entitlement.companyName,
          effectiveState: entitlement.effectiveState,
          isExpired: entitlement.isExpired,
          isReadOnly: entitlement.isReadOnly,
          isBlocked: entitlement.isBlocked,
          daysRemaining: entitlement.daysRemaining,
          graceDaysRemaining: entitlement.graceDaysRemaining,
          enabledFeatures: entitlement.enabledFeatures,
        },
      });
    }

    const reqRes = await query<{
      id: string;
      requested_plan: string;
      notes: string | null;
      status: string;
      created_at: string;
    }>(
      `SELECT id, requested_plan, notes, status, created_at::text
       FROM public.company_renewal_requests
       WHERE account_id = $1
       ORDER BY created_at DESC
       LIMIT 10`,
      [ctx.accountId]
    );

    return NextResponse.json({
      role: ctx.role,
      canManageBilling: true,
      entitlement,
      usage,
      renewalRequests: reqRes.rows,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const ctx = await getCurrentAccount({ allowBlockedRenewal: true });
    if (ctx.role !== 'owner' && ctx.role !== 'admin') {
      return NextResponse.json(
        { error: 'Only company owners or administrators can submit renewal requests.' },
        { status: 403 }
      );
    }

    const body = await request.json().catch(() => null);
    const requestedPlan =
      typeof body?.requestedPlan === 'string' && body.requestedPlan.trim()
        ? body.requestedPlan.trim()
        : 'paid_monthly';
    const notes =
      typeof body?.notes === 'string' ? body.notes.trim().slice(0, 1000) : null;

    const ins = await query<{ id: string; created_at: string }>(
      `INSERT INTO public.company_renewal_requests (
         account_id, requested_by_user_id, requested_plan, notes
       ) VALUES ($1, $2, $3, $4)
       RETURNING id, created_at::text`,
      [ctx.accountId, ctx.userId, requestedPlan, notes]
    );

    return NextResponse.json(
      { success: true, request: ins.rows[0] },
      { status: 201 }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
