import { query } from '@/lib/db/pool';

export async function reopenClosedConversation(
  conversation: { id: string; status?: string | null }
): Promise<boolean> {
  if (conversation.status !== 'closed') return false;

  try {
    await query(
      `UPDATE public.conversations
       SET status = 'open', updated_at = now()
       WHERE id = $1 AND status = 'closed'`,
      [conversation.id]
    );
    return true;
  } catch (error) {
    console.error('Error re-opening conversation:', error);
    return false;
  }
}
