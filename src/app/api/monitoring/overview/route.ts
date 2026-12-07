import { NextResponse } from 'next/server';
import { requirePermission, toErrorResponse } from '@/lib/auth/account';
import { listWorkspaceEmployees } from '@/lib/auth/employees';
import { withTenantTransaction } from '@/lib/db/pool';

export async function GET() {
  try {
    const ctx = await requirePermission('monitoring.view');

    const data = await withTenantTransaction(
      { accountId: ctx.accountId, userId: ctx.userId },
      async (client) => {
        const employees = await listWorkspaceEmployees({
          accountId: ctx.accountId,
          client,
        });

        const accountsRes = await client.query<{
          id: string;
          display_name: string | null;
          display_phone_number: string | null;
          ai_control_mode: string;
          status: string;
          human_active_count: number;
          ai_active_count: number;
          draft_only_count: number;
        }>(
          `SELECT wc.id,
                  wc.display_name,
                  wc.display_phone_number,
                  COALESCE(wc.ai_control_mode, 'ai_active') AS ai_control_mode,
                  wc.status,
                  COUNT(c.id) FILTER (
                    WHERE c.human_takeover_active = true OR c.ai_autoreply_disabled = true
                  )::int AS human_active_count,
                  COUNT(c.id) FILTER (
                    WHERE COALESCE(c.human_takeover_active, false) = false
                      AND COALESCE(c.ai_autoreply_disabled, false) = false
                      AND COALESCE(c.ai_control_mode, 'ai_active') = 'ai_active'
                  )::int AS ai_active_count,
                  COUNT(c.id) FILTER (
                    WHERE c.ai_control_mode = 'draft_only'
                  )::int AS draft_only_count
           FROM public.whatsapp_config wc
           LEFT JOIN public.conversations c
             ON c.whatsapp_config_id = wc.id AND c.account_id = wc.account_id
           WHERE wc.account_id = $1
           GROUP BY wc.id
           ORDER BY wc.is_default DESC, wc.created_at ASC`,
          [ctx.accountId]
        );

        const activeHumanConvsRes = await client.query<{
          id: string;
          contact_name: string | null;
          contact_phone: string | null;
          whatsapp_config_id: string | null;
          whatsapp_name: string | null;
          takeover_source: string | null;
          human_takeover_at: string | null;
          last_human_reply_at: string | null;
          ai_resume_at: string | null;
          manual_pause: boolean;
          escalation_locked: boolean;
          ai_handover_reason: string | null;
          last_message_text: string | null;
        }>(
          `SELECT c.id,
                  ct.name AS contact_name,
                  ct.phone AS contact_phone,
                  c.whatsapp_config_id,
                  wc.display_name AS whatsapp_name,
                  c.takeover_source,
                  c.human_takeover_at::text,
                  c.last_human_reply_at::text,
                  c.ai_resume_at::text,
                  COALESCE(c.manual_pause, false) AS manual_pause,
                  COALESCE(c.escalation_locked, false) AS escalation_locked,
                  c.ai_handover_reason,
                  c.last_message_text
           FROM public.conversations c
           LEFT JOIN public.contacts ct ON ct.id = c.contact_id
           LEFT JOIN public.whatsapp_config wc ON wc.id = c.whatsapp_config_id
           WHERE c.account_id = $1
             AND (c.human_takeover_active = true OR c.ai_autoreply_disabled = true)
           ORDER BY COALESCE(c.last_human_reply_at, c.human_takeover_at, c.updated_at) DESC
           LIMIT 30`,
          [ctx.accountId]
        );

        const aiHandledConvsRes = await client.query<{
          id: string;
          contact_name: string | null;
          contact_phone: string | null;
          whatsapp_config_id: string | null;
          whatsapp_name: string | null;
          ai_control_mode: string;
          ai_reply_count: number;
          last_message_at: string | null;
        }>(
          `SELECT c.id,
                  ct.name AS contact_name,
                  ct.phone AS contact_phone,
                  c.whatsapp_config_id,
                  wc.display_name AS whatsapp_name,
                  COALESCE(c.ai_control_mode, 'ai_active') AS ai_control_mode,
                  COALESCE(c.ai_reply_count, 0) AS ai_reply_count,
                  c.last_message_at::text
           FROM public.conversations c
           LEFT JOIN public.contacts ct ON ct.id = c.contact_id
           LEFT JOIN public.whatsapp_config wc ON wc.id = c.whatsapp_config_id
           WHERE c.account_id = $1
             AND COALESCE(c.human_takeover_active, false) = false
             AND COALESCE(c.ai_autoreply_disabled, false) = false
             AND COALESCE(c.ai_reply_count, 0) > 0
           ORDER BY c.last_message_at DESC NULLS LAST
           LIMIT 30`,
          [ctx.accountId]
        );

        const historyRes = await client.query<{
          id: string;
          conversation_id: string;
          contact_name: string | null;
          event_type: string;
          source: string;
          resume_at: string | null;
          created_at: string;
          actor_name: string | null;
        }>(
          `SELECT e.id,
                  e.conversation_id,
                  ct.name AS contact_name,
                  e.event_type,
                  e.source,
                  e.resume_at::text,
                  e.created_at::text,
                  p.full_name AS actor_name
           FROM public.conversation_takeover_events e
           LEFT JOIN public.conversations c ON c.id = e.conversation_id
           LEFT JOIN public.contacts ct ON ct.id = c.contact_id
           LEFT JOIN public.profiles p ON p.user_id = e.actor_user_id AND p.account_id = e.account_id
           WHERE e.account_id = $1
           ORDER BY e.created_at DESC
           LIMIT 40`,
          [ctx.accountId]
        );

        const leadsRes = await client.query<{
          id: string;
          conversation_id: string;
          crm_lead_id: string | null;
          customer_name: string | null;
          customer_phone: string | null;
          enquiry_summary: string | null;
          sync_status: string;
          whatsapp_config_id: string | null;
          updated_at: string;
        }>(
          `SELECT l.id,
                  l.conversation_id,
                  l.crm_lead_id,
                  COALESCE(ct.name, csc.customer_name) AS customer_name,
                  COALESCE(ct.phone, csc.customer_phone) AS customer_phone,
                  csc.enquiry_summary,
                  l.sync_status,
                  c.whatsapp_config_id,
                  l.updated_at::text
           FROM public.conversation_crm_leads l
           LEFT JOIN public.conversations c ON c.id::text = l.conversation_id AND c.account_id = l.account_id
           LEFT JOIN public.contacts ct ON ct.id = c.contact_id
           LEFT JOIN public.conversation_sales_context csc ON csc.conversation_id = l.conversation_id AND csc.account_id = l.account_id
           WHERE l.account_id = $1
           ORDER BY l.updated_at DESC
           LIMIT 30`,
          [ctx.accountId]
        ).catch(() => ({ rows: [] as never[] }));

        const pendingEnquiriesRes = await client.query<{
          conversation_id: string;
          customer_name: string | null;
          customer_phone: string | null;
          enquiry_summary: string | null;
          missing_fields: unknown;
          whatsapp_config_id: string | null;
          updated_at: string;
        }>(
          `SELECT csc.conversation_id,
                  COALESCE(csc.customer_name, ct.name) AS customer_name,
                  COALESCE(csc.customer_phone, ct.phone) AS customer_phone,
                  csc.enquiry_summary,
                  csc.missing_fields,
                  c.whatsapp_config_id,
                  csc.updated_at::text
           FROM public.conversation_sales_context csc
           LEFT JOIN public.conversations c ON c.id::text = csc.conversation_id AND c.account_id = csc.account_id
           LEFT JOIN public.contacts ct ON ct.id = c.contact_id
           WHERE csc.account_id = $1
             AND COALESCE(csc.enquiry_summary, '') <> ''
             AND COALESCE(csc.linked_crm_lead_id, '') = ''
           ORDER BY csc.updated_at DESC
           LIMIT 30`,
          [ctx.accountId]
        ).catch(() => ({ rows: [] as never[] }));

        const accountMap = new Map(accountsRes.rows.map((a) => [a.id, a]));
        const employeesWithStatus = employees.map((emp) => {
          const assignedAccounts = emp.assigned_whatsapp_config_ids
            .map((id) => accountMap.get(id))
            .filter(Boolean);
          const humanActive = assignedAccounts.reduce(
            (sum, a) => sum + (a?.human_active_count ?? 0),
            0
          );
          const aiActive = assignedAccounts.reduce(
            (sum, a) => sum + (a?.ai_active_count ?? 0),
            0
          );
          const draftOnly = assignedAccounts.reduce(
            (sum, a) => sum + (a?.draft_only_count ?? 0),
            0
          );
          return {
            ...emp,
            ai_summary: {
              human_active_conversations: humanActive,
              ai_active_conversations: aiActive,
              draft_only_conversations: draftOnly,
              assigned_number_modes: assignedAccounts.map((a) => ({
                id: a!.id,
                display_name: a!.display_name,
                ai_control_mode: a!.ai_control_mode,
              })),
            },
          };
        });

        return {
          employees: employeesWithStatus,
          whatsapp_accounts: accountsRes.rows,
          active_human_conversations: activeHumanConvsRes.rows,
          ai_handled_conversations: aiHandledConvsRes.rows,
          takeover_history: historyRes.rows,
          assigned_leads: leadsRes.rows,
          pending_enquiries: pendingEnquiriesRes.rows,
        };
      }
    );

    return NextResponse.json(data);
  } catch (err) {
    return toErrorResponse(err);
  }
}
