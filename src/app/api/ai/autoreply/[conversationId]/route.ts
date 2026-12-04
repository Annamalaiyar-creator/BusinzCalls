import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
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

    let convRows: Array<{ id: string; whatsapp_config_id?: string | null }>;
    try {
      const res = await query<{ id: string; whatsapp_config_id?: string | null }>(
        `SELECT id, whatsapp_config_id FROM public.conversations WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [conversationId, accountId]
      );
      convRows = res.rows;
    } catch (convErr) {
      console.error('[ai/autoreply] conversation lookup error:', convErr);
      return NextResponse.json(
        { error: t('common.failedToLoadConversation') },
        { status: 500 }
      );
    }
    if (convRows.length === 0) {
      return NextResponse.json(
        { error: t('common.conversationNotFound') },
        { status: 404 }
      );
    }
    if (convRows[0].whatsapp_config_id && !isAdminRole(role)) {
      await assertUserCanAccessConnection({
        accountId,
        userId,
        role,
        whatsappConfigId: convRows[0].whatsapp_config_id,
      });
    }

    try {
      if (paused) {
        if (assignToMe) {
          await query(
            `UPDATE public.conversations
             SET ai_autoreply_disabled = true, assigned_agent_id = $3, updated_at = now()
             WHERE id = $1 AND account_id = $2`,
            [conversationId, accountId, userId]
          );
        } else {
          await query(
            `UPDATE public.conversations
             SET ai_autoreply_disabled = true, updated_at = now()
             WHERE id = $1 AND account_id = $2`,
            [conversationId, accountId]
          );
        }
      } else {
        await query(
          `UPDATE public.conversations
           SET ai_autoreply_disabled = false,
               assigned_agent_id = NULL,
               ai_reply_count = 0,
               ai_handoff_summary = NULL,
               updated_at = now()
           WHERE id = $1 AND account_id = $2`,
          [conversationId, accountId]
        );
      }
    } catch (upErr) {
      console.error('[ai/autoreply] update error:', upErr);
      return NextResponse.json(
        { error: t('ai.updateConversationFailed') },
        { status: 500 }
      );
    }

    return NextResponse.json({ success: true, paused });
  } catch (err) {
    return toErrorResponse(err);
  }
}
