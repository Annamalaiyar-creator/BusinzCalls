import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';

/**
 * GET /api/ai/reply-logs?limit=50
 *
 * Returns recent AI automatic reply audit logs for the current tenant.
 * Never returns API keys or credentials.
 */
export async function GET(request: Request) {
  try {
    const { accountId } = await getCurrentAccount();
    const { searchParams } = new URL(request.url);
    const rawLimit = Number(searchParams.get('limit') ?? 50);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(200, Math.max(1, Math.floor(rawLimit)))
      : 50;

    const { rows } = await query(
      `SELECT id, conversation_id, contact_id, incoming_message_id,
              outgoing_message_id, provider, model, response_time_ms,
              prompt_tokens, completion_tokens, total_tokens,
              reply_status, failure_reason, skipped_reason,
              human_takeover, created_at
       FROM public.ai_reply_logs
       WHERE account_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [accountId, limit]
    );

    return NextResponse.json({ logs: rows });
  } catch (err) {
    return toErrorResponse(err);
  }
}
