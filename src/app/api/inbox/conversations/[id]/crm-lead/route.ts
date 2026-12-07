import { NextResponse } from 'next/server';
import { getCurrentEmployeeContext, toErrorResponse } from '@/lib/auth/account';
import { assertUserCanAccessConversation } from '@/lib/auth/resource-access';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { withTenantTransaction } from '@/lib/db/pool';
import { loadConversationSalesContext } from '@/lib/ai/sales-context';
import {
  getConversationCrmLead,
  getLeadAutomationSettings,
  processLeadAutomationForConversation,
} from '@/lib/leads/automation-service';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId, role, permissions } = await getCurrentEmployeeContext();
    const { id: conversationId } = await context.params;
    await assertUserCanAccessConversation({ accountId, userId, role, permissions, conversationId });
    const [lead, salesContext, settings] = await Promise.all([
      getConversationCrmLead(accountId, conversationId),
      loadConversationSalesContext(accountId, conversationId),
      getLeadAutomationSettings(accountId),
    ]);
    return NextResponse.json({
      lead,
      salesContext,
      crmConnected: Boolean(settings.integrationId),
      automationMode: settings.mode,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { accountId, userId, role, permissions } = await getCurrentEmployeeContext();
    const { id: conversationId } = await context.params;
    await assertUserCanAccessConversation({ accountId, userId, role, permissions, conversationId });
    const body = (await request.json().catch(() => ({}))) as { action?: string; disabled?: boolean };

    if (body.action === 'toggle_automation') {
      await withTenantTransaction({ accountId }, async (client) => {
        await client.query(
          `UPDATE public.conversation_crm_leads
           SET automation_disabled_for_conversation = $3, updated_at = NOW()
           WHERE account_id = $1 AND conversation_id = $2`,
          [accountId, conversationId, Boolean(body.disabled)]
        );
      });
      const lead = await getConversationCrmLead(accountId, conversationId);
      return NextResponse.json({ lead });
    }

    const convData = await withTenantTransaction({ accountId }, async (client) => {
      const convRes = await client.query<{
        contact_name: string | null;
        contact_phone: string | null;
        contact_email: string | null;
      }>(
        `SELECT c.name AS contact_name, c.phone AS contact_phone, c.email AS contact_email
         FROM public.conversations conv
         JOIN public.contacts c ON c.id = conv.contact_id AND c.account_id = conv.account_id
         WHERE conv.id = $1 AND conv.account_id = $2 LIMIT 1`,
        [conversationId, accountId]
      );
      const msgRes = await client.query<{ direction: string; content: string | null }>(
        `SELECT direction, content FROM public.messages
         WHERE conversation_id = $1 AND account_id = $2 AND content IS NOT NULL
         ORDER BY created_at DESC LIMIT 12`,
        [conversationId, accountId]
      );
      return {
        contact: convRes.rows[0] ?? null,
        messages: msgRes.rows.reverse().map((m) => ({
          role: (m.direction === 'inbound' ? 'user' : 'assistant') as 'user' | 'assistant',
          content: m.content ?? '',
        })),
      };
    });

    const salesContext = await loadConversationSalesContext(accountId, conversationId);
    const result = await processLeadAutomationForConversation({
      accountId,
      conversationId,
      contactName: convData.contact?.contact_name,
      contactPhone: convData.contact?.contact_phone,
      contactEmail: convData.contact?.contact_email,
      messages: convData.messages,
      salesContext,
      forceSync: body.action === 'sync' || body.action === 'create',
    });

    return NextResponse.json(result);
  } catch (err) {
    return toErrorResponse(err);
  }
}
