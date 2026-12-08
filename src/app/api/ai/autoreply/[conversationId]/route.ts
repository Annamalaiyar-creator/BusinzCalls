import { NextResponse } from 'next/server';
import { requirePermission, toErrorResponse } from '@/lib/auth/account';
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
import {
  activateHumanTakeover,
  resumeAiForConversation,
} from '@/lib/ai/takeover';

const t = getT('Api');

type Params = { params: Promise<{ conversationId: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const { accountId, userId, role } = await requirePermission('inbox.takeover');

    const limit = checkRateLimit(`ai-takeover:${userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);

    const { conversationId } = await params;
    const body = await request.json().catch(() => null);
    const action = typeof body?.action === 'string' ? body.action : null;
    const paused =
      typeof body?.paused === 'boolean'
        ? body.paused
        : action === 'pause' || action === 'takeover' || action === 'disable_ai'
          ? true
          : action === 'resume' || action === 'draft_only'
            ? false
            : null;

    if (paused === null) {
      return NextResponse.json(
        { error: t('ai.pausedRequired') },
        { status: 400 }
      );
    }
    const assignToMe = body?.assign_to_me === true;

    const txResult = await withTenantTransaction({ accountId, userId }, async (client) => {
      const res = await client.query<{ id: string; whatsapp_config_id?: string | null }>(
        `SELECT id, whatsapp_config_id FROM public.conversations WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [conversationId, accountId]
      );
      if (res.rows.length === 0) {
        return { status: 'NOT_FOUND' as const };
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

      if (action === 'draft_only') {
        await client.query(
          `UPDATE public.conversations
           SET human_takeover_active = false,
               ai_autoreply_disabled = false,
               manual_pause = false,
               ai_control_mode = 'draft_only',
               takeover_fence_version = COALESCE(takeover_fence_version, 0) + 1,
               updated_at = now()
           WHERE id = $1 AND account_id = $2`,
          [conversationId, accountId]
        );
        await client.query(
          `UPDATE public.ai_request_queue
           SET status = 'cancelled',
               cancelled_reason = 'draft_only_enabled',
               updated_at = now()
           WHERE account_id = $1 AND conversation_id = $2 AND status IN ('queued', 'processing')`,
          [accountId, conversationId]
        ).catch(() => {});
        await client.query(
          `INSERT INTO public.conversation_takeover_events (
             account_id, conversation_id, whatsapp_config_id, actor_user_id,
             event_type, source, details
           ) VALUES ($1, $2, $3, $4, 'draft_mode_enabled', 'manual_dashboard', '{}'::jsonb)`,
          [accountId, conversationId, res.rows[0].whatsapp_config_id ?? null, userId]
        );
      } else if (action === 'disable_ai') {
        await activateHumanTakeover({
          accountId,
          conversationId,
          whatsappConfigId: res.rows[0].whatsapp_config_id ?? null,
          source: 'manual_dashboard',
          actorUserId: userId,
          isManualPause: true,
          assignToActor: assignToMe,
          client,
        });
        await client.query(
          `UPDATE public.conversations
           SET ai_control_mode = 'ai_disabled', updated_at = now()
           WHERE id = $1 AND account_id = $2`,
          [conversationId, accountId]
        );
      } else if (paused) {
        await activateHumanTakeover({
          accountId,
          conversationId,
          whatsappConfigId: res.rows[0].whatsapp_config_id ?? null,
          source: 'manual_dashboard',
          actorUserId: userId,
          isManualPause: body?.manual_pause !== false,
          assignToActor: assignToMe,
          client,
        });
      } else {
        await resumeAiForConversation({
          accountId,
          conversationId,
          actorUserId: userId,
          source: 'manual_dashboard',
          client,
        });
      }

      if (typeof body?.ai_agent_id === 'string' && body.ai_agent_id.trim()) {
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
      return { status: 'OK' as const };
    });

    if (txResult.status === 'NOT_FOUND') {
      return NextResponse.json(
        { error: t('common.conversationNotFound') },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      paused,
      action: action ?? (paused ? 'pause' : 'resume'),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
