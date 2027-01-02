import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';

export const maxDuration = 30;

// POST /api/voice/local/speak
// Synthesizes free unlimited speech via the self-hosted Piper TTS service (LOCAL_VOICE_URL).
export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('agent', async () => {
      const baseUrl = (process.env.LOCAL_VOICE_URL || '').trim().replace(/\/+$/, '');
      if (!baseUrl) {
        return NextResponse.json(
          { error: 'Self-hosted voice service (LOCAL_VOICE_URL) is not configured.' },
          { status: 503 }
        );
      }

      const body = (await request.json().catch(() => ({}))) as {
        text?: string;
        language?: string;
        voice?: string;
      };
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) {
        return NextResponse.json({ error: 'Text is required.' }, { status: 400 });
      }

      const res = await fetch(`${baseUrl}/speak`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: text.slice(0, 1500),
          language: body.language || 'en',
          voice: body.voice || undefined,
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        return NextResponse.json(
          { error: msg || `Local Piper TTS failed (${res.status}).` },
          { status: 502 }
        );
      }

      const wav = await res.arrayBuffer();
      return new NextResponse(wav, {
        status: 200,
        headers: {
          'Content-Type': 'audio/wav',
          'Cache-Control': 'no-store',
        },
      });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
