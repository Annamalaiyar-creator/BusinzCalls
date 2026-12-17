import { NextResponse } from 'next/server';
import { toErrorResponse, withRole } from '@/lib/auth/account';
import { assertCompanyOutboundAllowed } from '@/lib/entitlements/service';
import { query } from '@/lib/db/pool';
import { sendReactionMessage } from '@/lib/whatsapp/meta-api';
import {
  ConnectionAccessError,
  resolveConnectionForSend,
} from '@/lib/whatsapp/connections';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';
import {
  removeBusinessReaction,
  setBusinessReaction,
} from '@/lib/inbox/business-reaction';

const t = getT('Api');

/**
 * POST /api/whatsapp/react
 *
 * Body: { message_id: <internal UUID>, emoji: <single emoji or "" to remove> }
 *
 * Sends the reaction to Meta and mirrors it into `message_reactions`
 * (delete on empty emoji). Customer-side reactions are handled by the
 * webhook — this route only writes `actor_type = 'agent'` rows.
 */
export async function POST(request: Request) {
  try {
    // Reacting is a write operation (`canSendMessages`), and it pushes the
    // reaction to Meta before mirroring it locally — so, as on /send, a
    // missing role check let a read-only viewer put a visible reaction on
    // the customer's message even though RLS blocked the local mirror.
    return await withRole('agent', async ({ accountId, userId, role }) => {
    await assertCompanyOutboundAllowed(accountId);

    const limit = checkRateLimit(`react:${userId}`, RATE_LIMITS.react);
    if (!limit.success) {
      return rateLimitResponse(limit);
    }

    const body = await request.json();
    const { message_id, emoji } = body as {
      message_id?: string;
      emoji?: string;
    };

    if (!message_id || typeof emoji !== 'string') {
      return NextResponse.json(
        { error: t('react.idEmojiRequired') },
        { status: 400 }
      );
    }

    // Resolve target message + its conversation; verify ownership.
    const { rows: msgRows } = await query<{
      id: string;
      message_id: string | null;
      conversation_id: string;
    }>(
      `SELECT id, message_id, conversation_id
       FROM public.messages
       WHERE id = $1
       LIMIT 1`,
      [message_id]
    );
    const targetMessage = msgRows[0];

    if (!targetMessage) {
      return NextResponse.json(
        { error: t('react.messageNotFound') },
        { status: 404 }
      );
    }

    if (!targetMessage.message_id) {
      // No Meta ID yet — usually a sending/failed agent message. We can't
      // tell Meta to react to a message it never received.
      return NextResponse.json({ error: t('react.notSent') }, { status: 400 });
    }

    const { rows: convRows } = await query<{
      id: string;
      account_id: string;
      whatsapp_config_id: string | null;
      phone: string | null;
      wa_user_id: string | null;
    }>(
      `SELECT c.id, c.account_id, c.whatsapp_config_id, ct.phone, ct.wa_user_id
       FROM public.conversations c
       LEFT JOIN public.contacts ct ON ct.id = c.contact_id
       WHERE c.id = $1 AND c.account_id = $2
       LIMIT 1`,
      [targetMessage.conversation_id, accountId]
    );
    const conversation = convRows[0];

    if (!conversation) {
      return NextResponse.json(
        { error: t('common.conversationNotFound') },
        { status: 404 }
      );
    }

    const contact = {
      phone: conversation.phone,
      wa_user_id: conversation.wa_user_id,
    };
    // Phone number, or the business-scoped user ID for a contact Meta
    // never gave us a number for (issue #519).
    const sendTarget = resolveContactSendTarget(contact);
    if (!sendTarget) {
      return NextResponse.json(
        { error: t('react.contactNoPhone') },
        { status: 400 }
      );
    }

    let resolvedConn;
    try {
      resolvedConn = await resolveConnectionForSend({
        accountId,
        requestedConfigId: conversation.whatsapp_config_id,
        conversationId: conversation.id,
        userId,
        role,
      });
    } catch (err) {
      if (err instanceof ConnectionAccessError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }

    try {
      await sendReactionMessage({
        phoneNumberId: resolvedConn.phoneNumberId,
        accessToken: resolvedConn.accessToken,
        to: sendTarget.target,
        targetMessageId: targetMessage.message_id,
        emoji,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : t('react.unknownMetaError');
      console.error('[whatsapp/react] Meta send failed:', message);
      return NextResponse.json(
        { error: t('react.metaError', { message }) },
        { status: 502 }
      );
    }

    // Mirror into DB. Empty emoji = removal.
    if (emoji === '') {
      const delError = await removeBusinessReaction(targetMessage.id);

      if (delError) {
        console.error('[whatsapp/react] DB delete failed:', delError.message);
        return NextResponse.json(
          { error: t('react.dbDeleteFailed') },
          { status: 500 }
        );
      }
    } else {
      const upsertError = await setBusinessReaction(
        {
          messageId: targetMessage.id,
          conversationId: targetMessage.conversation_id,
        },
        userId,
        emoji
      );

      if (upsertError) {
        console.error(
          '[whatsapp/react] DB upsert failed:',
          upsertError.message
        );
        return NextResponse.json(
          { error: t('react.dbUpsertFailed') },
          { status: 500 }
        );
      }
    }

    return NextResponse.json({ success: true });
    });
  } catch (error) {
    // requireRole throws Unauthorized/Forbidden; toErrorResponse maps
    // those to 401/403 and collapses anything else to a generic 500.
    console.error('Error in WhatsApp react POST:', error);
    return toErrorResponse(error);
  }
}
