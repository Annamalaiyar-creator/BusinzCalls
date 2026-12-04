import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { withTenantTransaction } from '@/lib/db/pool';
import { isAdminRole } from '@/lib/whatsapp/connections';

/**
 * GET /api/ai/reply-logs?limit=50
 *
 * Returns recent AI automatic reply audit logs for the current tenant.
 * Sales agents only see logs for WhatsApp connections assigned to them.
 * Never returns API keys or credentials.
 */
export async function GET(request: Request) {
  try {
    const { accountId, userId, role } = await getCurrentAccount();
    const { searchParams } = new URL(request.url);
    const rawLimit = Number(searchParams.get('limit') ?? 50);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(200, Math.max(1, Math.floor(rawLimit)))
      : 50;

    const admin = isAdminRole(role);
    const { rows } = await withTenantTransaction({ accountId, userId }, (client) =>
      admin
        ? client.query(
            `SELECT id, conversation_id, contact_id, incoming_message_id,
                    outgoing_message_id, whatsapp_config_id, provider, model, response_time_ms,
                    prompt_tokens, completion_tokens, total_tokens,
                    reply_status, failure_reason, skipped_reason,
                    human_takeover, created_at
             FROM public.ai_reply_logs
             WHERE account_id = $1
             ORDER BY created_at DESC
             LIMIT $2`,
            [accountId, limit]
          )
        : client.query(
            `SELECT l.id, l.conversation_id, l.contact_id, l.incoming_message_id,
                    l.outgoing_message_id, l.whatsapp_config_id, l.provider, l.model, l.response_time_ms,
                    l.prompt_tokens, l.completion_tokens, l.total_tokens,
                    l.reply_status, l.failure_reason, l.skipped_reason,
                    l.human_takeover, l.created_at
             FROM public.ai_reply_logs l
             INNER JOIN public.whatsapp_account_assignments waa
               ON waa.whatsapp_config_id = l.whatsapp_config_id
              AND waa.account_id = l.account_id
              AND waa.user_id = $2
             WHERE l.account_id = $1
             ORDER BY l.created_at DESC
             LIMIT $3`,
            [accountId, userId, limit]
          )
    );

    return NextResponse.json({ logs: rows });
  } catch (err) {
    return toErrorResponse(err);
  }
}
