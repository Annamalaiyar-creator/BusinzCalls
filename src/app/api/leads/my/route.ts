import { NextResponse } from 'next/server';
import { getCurrentEmployeeContext, toErrorResponse } from '@/lib/auth/account';
import { hasPermission } from '@/lib/auth/permissions';
import { withTenantTransaction } from '@/lib/db/pool';

export async function GET() {
  try {
    const ctx = await getCurrentEmployeeContext();
    const canViewAll = hasPermission(ctx.permissions, 'leads.manage_all');
    const canViewAssigned = hasPermission(ctx.permissions, 'leads.view_assigned');
    if (!canViewAll && !canViewAssigned) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const leads = await withTenantTransaction(
      { accountId: ctx.accountId, userId: ctx.userId },
      async (client) => {
        const res = await client.query<{
          id: string;
          conversation_id: string;
          crm_lead_id: string | null;
          customer_name: string | null;
          customer_phone: string | null;
          customer_email: string | null;
          company_name: string | null;
          enquiry_summary: string | null;
          sync_status: string;
          whatsapp_config_id: string | null;
          whatsapp_name: string | null;
          updated_at: string;
        }>(
          `SELECT l.id,
                  l.conversation_id,
                  l.crm_lead_id,
                  COALESCE(ct.name, csc.customer_name) AS customer_name,
                  COALESCE(ct.phone, csc.customer_phone) AS customer_phone,
                  csc.customer_email,
                  csc.company_name,
                  csc.enquiry_summary,
                  l.sync_status,
                  c.whatsapp_config_id,
                  wc.display_name AS whatsapp_name,
                  l.updated_at::text
           FROM public.conversation_crm_leads l
           LEFT JOIN public.conversations c
             ON c.id::text = l.conversation_id AND c.account_id = l.account_id
           LEFT JOIN public.contacts ct ON ct.id = c.contact_id
           LEFT JOIN public.whatsapp_config wc ON wc.id = c.whatsapp_config_id
           LEFT JOIN public.conversation_sales_context csc
             ON csc.conversation_id = l.conversation_id AND csc.account_id = l.account_id
           WHERE l.account_id = $1
             AND (
               $2::boolean = true
               OR c.assigned_agent_id = $3
               OR c.whatsapp_config_id IN (
                 SELECT waa.whatsapp_config_id
                 FROM public.whatsapp_account_assignments waa
                 WHERE waa.account_id = $1 AND waa.user_id = $3
               )
             )
           ORDER BY l.updated_at DESC
           LIMIT 100`,
          [ctx.accountId, canViewAll, ctx.userId]
        ).catch(() => ({ rows: [] as never[] }));

        return res.rows;
      }
    );

    return NextResponse.json({ leads });
  } catch (err) {
    return toErrorResponse(err);
  }
}
