import { query } from '@/lib/db/pool';
import type { ChatMessage } from './types';
import { aiContextMessageLimit } from './defaults';

interface DbMessage {
  sender_type: 'customer' | 'agent' | 'bot';
  content_text: string | null;
}

export async function buildConversationContext(
  conversationId: string,
  limit: number = aiContextMessageLimit()
): Promise<ChatMessage[]> {
  const { rows } = await query<DbMessage>(
    `SELECT sender_type, content_text
     FROM public.messages
     WHERE conversation_id = $1 AND content_type = 'text'
     ORDER BY created_at DESC
     LIMIT $2`,
    [conversationId, limit]
  );

  return rows
    .slice()
    .reverse()
    .filter((m) => m.content_text && m.content_text.trim())
    .map((m) => ({
      role: m.sender_type === 'customer' ? 'user' : 'assistant',
      content: m.content_text!.trim(),
    }));
}
