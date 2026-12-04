import { query } from '@/lib/db/pool';
import { loadAiConfig } from './config';
import { buildConversationContext } from './context';
import { retrieveKnowledge } from './knowledge';
import { generateReply } from './generate';
import { buildSystemPrompt } from './defaults';
import { buildHandoffSummary } from './handoff';
import { logAiUsage } from './usage';
import { latestUserMessage } from './query';
import {
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send';
import { sendTypingIndicator } from '@/lib/whatsapp/meta-api';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

interface DispatchArgs {
  accountId: string;
  conversationId: string;
  contactId: string;
  configOwnerUserId: string;
  inboundMessageId?: string;
}

export async function dispatchInboundToAiReply(
  args: DispatchArgs
): Promise<void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
  } = args;

  try {
    const config = await loadAiConfig(accountId);
    if (!config || !config.autoReplyEnabled) return;

    const { rows: autoResponders } = await query<{ id: string }>(
      `SELECT id FROM public.automations
       WHERE account_id = $1
         AND is_active = true
         AND trigger_type = ANY($2::text[])
       LIMIT 1`,
      [accountId, ['new_message_received', 'keyword_match']]
    );
    if (autoResponders.length > 0) return;

    const { rows: convRows } = await query<{
      assigned_agent_id: string | null;
      ai_autoreply_disabled: boolean;
      ai_reply_count: number;
    }>(
      `SELECT assigned_agent_id, ai_autoreply_disabled, ai_reply_count
       FROM public.conversations
       WHERE id = $1 AND account_id = $2
       LIMIT 1`,
      [conversationId, accountId]
    );
    const conv = convRows[0];
    if (!conv) return;
    if (conv.assigned_agent_id) return;
    if (conv.ai_autoreply_disabled) return;
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) return;

    const messages = await buildConversationContext(conversationId);
    if (messages.length === 0) return;

    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount
    );
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`
      );
      return;
    }

    if (inboundMessageId) {
      await showTypingIndicator(accountId, inboundMessageId);
    }

    const knowledge = await retrieveKnowledge(
      accountId,
      config,
      latestUserMessage(messages)
    );

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
    });

    const { text, handoff, usage } = await generateReply({
      config,
      systemPrompt,
      messages,
    });

    void logAiUsage({
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    });

    if (handoff || !text) {
      const summary = buildHandoffSummary({
        messages,
        replyCount: conv.ai_reply_count ?? 0,
      });
      await query(
        `UPDATE public.conversations
         SET ai_autoreply_disabled = true,
             ai_handoff_summary = $2
         WHERE id = $1 AND account_id = $3`,
        [conversationId, summary, accountId]
      );
      if (config.handoffAgentId) {
        await query(
          `UPDATE public.conversations
           SET assigned_agent_id = $2
           WHERE id = $1 AND account_id = $3 AND assigned_agent_id IS NULL`,
          [conversationId, config.handoffAgentId, accountId]
        );
      }
      return;
    }

    if (
      inboundMessageId &&
      (await hasNewerInbound(conversationId, inboundMessageId))
    ) {
      return;
    }

    const { rows: claimedRows } = await query<{ id: string }>(
      `UPDATE public.conversations
       SET ai_reply_count = ai_reply_count + 1
       WHERE id = $1
         AND account_id = $2
         AND ai_reply_count < $3
         AND ai_autoreply_disabled = false
       RETURNING id`,
      [conversationId, accountId, config.autoReplyMaxPerConversation]
    );
    if (claimedRows.length === 0) return;

    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text,
      aiGenerated: true,
    });
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err);
  }
}

async function hasNewerInbound(
  conversationId: string,
  inboundMessageId: string
): Promise<boolean> {
  try {
    const { rows } = await query<{ message_id: string | null }>(
      `SELECT message_id
       FROM public.messages
       WHERE conversation_id = $1 AND sender_type = 'customer'
       ORDER BY created_at DESC
       LIMIT 1`,
      [conversationId]
    );
    if (rows.length === 0) return false;
    return rows[0].message_id !== inboundMessageId;
  } catch {
    return false;
  }
}

async function showTypingIndicator(
  accountId: string,
  inboundMessageId: string
): Promise<void> {
  try {
    const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
      accountId
    );
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    });
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing):', err);
  }
}
