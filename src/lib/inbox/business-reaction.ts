import { query, withTenantTransaction } from '@/lib/db/pool';
export {
  businessReactionOn,
  groupReactions,
  withBusinessReaction,
  type ReactionGroup,
} from './business-reaction-utils';

export async function removeBusinessReaction(
  messageId: string
): Promise<{ message: string } | null> {
  try {
    await query(
      `DELETE FROM public.message_reactions
       WHERE message_id = $1 AND actor_type = 'agent'`,
      [messageId]
    );
    return null;
  } catch (error) {
    return { message: error instanceof Error ? error.message : String(error) };
  }
}

export async function setBusinessReaction(
  target: { messageId: string; conversationId: string },
  userId: string,
  emoji: string,
  accountId?: string
): Promise<{ message: string } | null> {
  try {
    const run = async (exec: typeof query) => {
      await exec(
        `DELETE FROM public.message_reactions
         WHERE message_id = $1 AND actor_type = 'agent' AND actor_id IS DISTINCT FROM $2`,
        [target.messageId, userId]
      );
      await exec(
        `INSERT INTO public.message_reactions (
           message_id, conversation_id, actor_type, actor_id, emoji
         ) VALUES ($1, $2, 'agent', $3, $4)
         ON CONFLICT (message_id, actor_type, actor_id)
         DO UPDATE SET emoji = EXCLUDED.emoji`,
        [target.messageId, target.conversationId, userId, emoji]
      );
    };

    if (accountId) {
      await withTenantTransaction({ accountId, userId }, (client) =>
        run((text, params) => client.query(text, params))
      );
    } else {
      await run(query);
    }
    return null;
  } catch (error) {
    return { message: error instanceof Error ? error.message : String(error) };
  }
}
