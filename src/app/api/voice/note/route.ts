import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { synthesizeSpeech } from '@/lib/voice/tts';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { buildMediaPath } from '@/lib/storage/upload-media';

// POST /api/voice/note — generate a free TTS voice note, upload it to
// chat-media, and (optionally) send it as an audio message in a
// conversation. Returns the public media URL either way.
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(`voice-note:${userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => ({}));
    const text = typeof body?.text === 'string' ? body.text : '';
    const lang = typeof body?.lang === 'string' ? body.lang : 'en';
    const conversationId =
      typeof body?.conversation_id === 'string' ? body.conversation_id : null;
    const contactId =
      typeof body?.contact_id === 'string' ? body.contact_id : null;

    if (!text.trim()) {
      return NextResponse.json({ error: 'text is required' }, { status: 400 });
    }

    const audio = await synthesizeSpeech(text, lang);

    const admin = supabaseAdmin();
    const path = buildMediaPath(
      accountId,
      'voice-note.mp3',
      Date.now(),
      'voice'
    );
    const { error: upErr } = await admin.storage
      .from('chat-media')
      .upload(path, audio, { contentType: 'audio/mpeg', upsert: false });
    if (upErr) {
      return NextResponse.json(
        { error: `Storage upload failed: ${upErr.message}` },
        { status: 500 }
      );
    }
    const { data: pub } = admin.storage.from('chat-media').getPublicUrl(path);
    const mediaUrl = pub.publicUrl;

    let messageId: string | null = null;
    let whatsappMessageId: string | null = null;

    if (conversationId) {
      const result = await sendMessageToConversation(supabase, accountId, {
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
