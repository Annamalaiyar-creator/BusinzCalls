import { query } from '@/lib/db/pool';

export async function claimFirstInboundMessage(
  conversation: { id: string; first_inbound_at?: string | null },
  receivedAt: string
): Promise<boolean> {
  if (conversation.first_inbound_at) return false;

  try {
    const res = await query<{ id: string }>(
      `UPDATE public.conversations
       SET first_inbound_at = $1
       WHERE id = $2 AND first_inbound_at IS NULL
       RETURNING id`,
      [receivedAt, conversation.id]
    );
    return res.rows.length > 0;
  } catch (error) {
    console.error('Error claiming first inbound message:', error);
    return false;
  }
}
