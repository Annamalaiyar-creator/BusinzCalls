import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { synthesizeSpeech } from '@/lib/voice/tts';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import { writeTenantFile } from '@/lib/storage/native-storage';

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('agent');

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
  } catch (error) {
    console.error('Error in voice note POST:', error);
    return toErrorResponse(error);
  }
}
