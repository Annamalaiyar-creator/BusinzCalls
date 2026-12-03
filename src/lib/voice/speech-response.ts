import { NextResponse } from 'next/server';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { MAX_SPOKEN_CHARS, NATURAL_VOICES } from './natural-voices';
import { naturalVoiceInstalled, synthesize } from './voice-server';

/** Several sentences per answer, so higher than the answer limit. */
const LIMIT = { limit: 240, windowMs: 60_000 };

/** One sentence as audio, made on this machine. */
export async function speechResponse(
  request: Request,
  userId: string
): Promise<Response> {
  const limit = checkRateLimit(`ai-voice-speech:${userId}`, LIMIT);
  if (!limit.success) return rateLimitResponse(limit);

  const body = await request.json().catch(() => null);
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  const voice = NATURAL_VOICES.find((v) => v.id === body?.voice)?.id;
  if (!text || text.length > MAX_SPOKEN_CHARS || !voice)
    return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  if (!naturalVoiceInstalled())
    return NextResponse.json({ error: 'Not available' }, { status: 404 });

  try {
    const audio = await synthesize(text, voice, request.signal);
    return new Response(audio, {
      headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    if (!request.signal.aborted)
      console.error('[ai/voice-test/speech] error:', err);
    return NextResponse.json({ error: 'Voice failed' }, { status: 502 });
  }
}
