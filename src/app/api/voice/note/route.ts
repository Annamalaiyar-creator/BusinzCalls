import { NextResponse } from 'next/server';
import { toErrorResponse, withRole } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { synthesizeSpeech } from '@/lib/voice/tts';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import { writeTenantFile } from '@/lib/storage/native-storage';
import {
  assertUserCanAccessConnection,
  ConnectionAccessError,
  isAdminRole,
} from '@/lib/whatsapp/connections';

export async function POST(request: Request) {
  try {
    return await withRole('agent', async ({ accountId, userId, role }) => {
    const limit = checkRateLimit(`voice-note:${userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => ({}));
    const text = typeof body?.text === 'string' ? body.text : '';
    const lang = typeof body?.lang === 'string' ? body.lang : 'en';
    const conversationId =
      typeof body?.conversation_id === 'string' ? body.conversation_id : null;

    if (!text.trim()) {
      return NextResponse.json({ error: 'text is required' }, { status: 400 });
    }

    if (conversationId) {
      const { rows: convRows } = await query<{
        whatsapp_config_id: string | null;
      }>(
        `SELECT whatsapp_config_id FROM public.conversations WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [conversationId, accountId]
      );
      if (!convRows[0]) {
        return NextResponse.json(
          { error: 'Conversation not found' },
          { status: 404 }
        );
      }
      if (convRows[0].whatsapp_config_id && !isAdminRole(role)) {
        try {
          await assertUserCanAccessConnection({
            accountId,
            userId,
            role,
            whatsappConfigId: convRows[0].whatsapp_config_id,
          });
        } catch (err) {
          if (err instanceof ConnectionAccessError) {
            return NextResponse.json(
              { error: err.message },
              { status: err.status }
            );
          }
          throw err;
        }
      }
    }

    const audio = await synthesizeSpeech(text, lang);
    const bytes = new Uint8Array(audio);

    const written = await writeTenantFile({
      accountId,
      bucket: 'chat-media',
      originalName: 'voice-note.mp3',
      mimeType: 'audio/mpeg',
      bytes,
    });

    const { rows: storedRows } = await query<{ id: string }>(
      `INSERT INTO public.stored_files (
         account_id, uploaded_by, bucket, storage_key, original_name, mime_type, size_bytes
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        accountId,
        userId,
        'chat-media',
        written.storageKey,
        'voice-note.mp3',
        'audio/mpeg',
        written.sizeBytes,
      ]
    );

    const origin =
      process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/+$/, '') || '';
    const mediaUrl = `${origin}/api/native-storage/${storedRows[0].id}`;

    let messageId: string | null = null;
    let whatsappMessageId: string | null = null;

    if (conversationId) {
      const result = await sendMessageToConversation(accountId, {
        conversationId,
        messageType: 'audio',
        mediaUrl,
        senderId: userId,
      });
      messageId = result.messageId;
      whatsappMessageId = result.whatsappMessageId;
    }

    return NextResponse.json({
      success: true,
      media_url: mediaUrl,
      message_id: messageId,
      whatsapp_message_id: whatsappMessageId,
    });
    });
  } catch (error) {
    console.error('Error in voice note POST:', error);
    return toErrorResponse(error);
  }
}
