import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenantTransaction } from '@/lib/db/pool';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';
import {
  assertUserCanAccessConnection,
  isAdminRole,
} from '@/lib/whatsapp/connections';

const t = getT('Api');

type Params = { params: Promise<{ conversationId: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const { accountId, userId, role } = await requireRole('agent');

    const limit = checkRateLimit(`ai-takeover:${userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);

    const { conversationId } = await params;
    const body = await request.json().catch(() => null);
    if (!body || typeof body.paused !== 'boolean') {
      return NextResponse.json(
        { error: t('ai.pausedRequired') },
        { status: 400 }
      );
    }
    const paused = body.paused as boolean;
    const assignToMe = body.assign_to_me === true;

    const txResult = await withTenantTransaction({ accountId, userId }, async (client) => {
      const res = await client.query<{ id: string; whatsapp_config_id?: string | null }>(
        `SELECT id, whatsapp_config_id FROM public.conversations WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [conversationId, accountId]
      );
      if (res.rows.length === 0) {
        return 'NOT_FOUND' as const;
      }
      if (res.rows[0].whatsapp_config_id && !isAdminRole(role)) {
        await assertUserCanAccessConnection({
          accountId,
          userId,
          role,
          whatsappConfigId: res.rows[0].whatsapp_config_id,
          client,
        });
      }

      if (paused) {
        if (assignToMe) {
          await client.query(
            `UPDATE public.conversations
             SET ai_autoreply_disabled = true, assigned_agent_id = $3, updated_at = now()
             WHERE id = $1 AND account_id = $2`,
            [conversationId, accountId, userId]
          );
        } else {
          await client.query(
            `UPDATE public.conversations
             SET ai_autoreply_disabled = true, updated_at = now()
             WHERE id = $1 AND account_id = $2`,
            [conversationId, accountId]
          );
        }
      } else {
        await client.query(
          `UPDATE public.conversations
           SET ai_autoreply_disabled = false,
               assigned_agent_id = NULL,
               ai_reply_count = 0,
               ai_handoff_summary = NULL,
               updated_at = now()
           WHERE id = $1 AND account_id = $2`,
          [conversationId, accountId]
        );
        await client.query(
          `UPDATE public.conversations SET ai_handover_reason = NULL WHERE id = $1 AND account_id = $2`,
          [conversationId, accountId]
        ).catch(() => {});
      }

      if (typeof body.ai_agent_id === 'string' && body.ai_agent_id.trim()) {
        await client.query(
          `UPDATE public.conversations
           SET ai_agent_id = $3
           WHERE id = $1 AND account_id = $2
             AND EXISTS (
               SELECT 1 FROM public.ai_agents a
               WHERE a.id = $3 AND a.account_id = $2 AND a.archived_at IS NULL
             )`,
          [conversationId, accountId, body.ai_agent_id.trim()]
        );
      }
      return 'OK' as const;
    });

    if (txResult === 'NOT_FOUND') {
      return NextResponse.json(
        { error: t('common.conversationNotFound') },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true, paused });
  } catch (err) {
    return toErrorResponse(err);
  }
}
