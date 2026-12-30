import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { languageForTag, speechCode } from '@/lib/voice/language';
import { synthesizeSpeech } from '@/lib/voice/tts';

/** Several sentences per answer, so higher than the answer limit. */
const LIMIT = { limit: 240, windowMs: 60_000 };
const MAX_CHARS = 600;

/**
 * POST /api/ai/voice-test/tts  (agent+)
 *
 * One reply sentence in a language the on-device voices can't speak, such as
 * Tamil or Hindi. Body: { text, lang } where lang is a supported BCP-47 tag.
 */
export async function POST(request: Request) {
  try {
    const { userId } = await requireRole('agent');
    const limit = checkRateLimit(`ai-voice-tts:${userId}`, LIMIT);
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => null);
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    const lang = typeof body?.lang === 'string' ? body.lang : '';
    const code = languageForTag(lang) ? speechCode(lang) : null;
    if (!text || text.length > MAX_CHARS || !code) {
      return NextResponse.json({ error: 'Bad request' }, { status: 400 });
    }

    try {
      const audio = await synthesizeSpeech(text, code);
      return new Response(new Uint8Array(audio), {
        headers: {
          'Content-Type': 'audio/mpeg',
          'Cache-Control': 'no-store',
        },
      });
    } catch (err) {
      console.error('[ai/voice-test/tts] error:', err);
      return NextResponse.json({ error: 'Voice failed' }, { status: 502 });
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}
