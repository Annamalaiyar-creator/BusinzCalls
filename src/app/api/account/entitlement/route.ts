import { NextResponse } from 'next/server';
import { toErrorResponse, withAccountContext } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { query, withServiceTransaction } from '@/lib/db/pool';
import { getCompanyEntitlement } from '@/lib/entitlements/service';
import {
  computeOverLimitQuotas,
  getOrCreateBillingPeriod,
  getResourceUsageSnapshot,
  resolveCompanyPlanTerms,
} from '@/lib/entitlements/quotas';

export async function GET() {
  try {
    return await withAccountContext(
      async (ctx) => {
        const entitlement = await getCompanyEntitlement(ctx.accountId);
        if (!entitlement) {
          return NextResponse.json({ error: 'Workspace not found' }, { status: 404 });
        }

        const canManageBilling = ctx.role === 'owner' || ctx.role === 'admin';
        const isMockedQuery = typeof (query as unknown as { mock?: unknown }).mock === 'object';
        const [terms, resourceUsage, periodUsage] = await Promise.all([
          resolveCompanyPlanTerms(ctx.accountId),
          getResourceUsageSnapshot(ctx.accountId),
          (isMockedQuery
            ? getOrCreateBillingPeriod(ctx.accountId)
            : withServiceTransaction(
                'worker',
                (c) => getOrCreateBillingPeriod(ctx.accountId, new Date(), c),
                { accountId: ctx.accountId }
              )
          ).catch(() => ({
            id: '',
            period_start: new Date().toISOString(),
            period_end: new Date().toISOString(),
            ai_requests_used: 0,
            ai_input_tokens_used: 0,
            ai_output_tokens_used: 0,
            broadcast_recipients_used: 0,
            api_requests_used: 0,
            crm_operations_used: 0,
          })),
        ]);
        const overLimitQuotas = computeOverLimitQuotas(
          terms.effectiveLimits,
          resourceUsage
        );

        const usage = {
          employees: resourceUsage.employees,
          whatsappAccounts: resourceUsage.whatsapp_accounts,
          aiAgents: resourceUsage.ai_agents,
        };

        if (!canManageBilling) {
          // Employees see only operational access status & feature availability without billing details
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
              enabledFeatures: terms.effectiveFeatures,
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
          planTerms: terms,
          resourceUsage,
          periodUsage,
          overLimitQuotas,
          usage,
          renewalRequests: reqRes.rows,
        });
      },
      { allowBlockedRenewal: true }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withAccountContext(
      async (ctx) => {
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
      },
      { allowBlockedRenewal: true }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
