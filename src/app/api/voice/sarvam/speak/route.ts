import { NextResponse } from 'next/server';
import { withRole } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { getDecryptedSarvamConfig } from '@/lib/voice/whatsapp-calling';

// POST /api/voice/sarvam/speak
// Synthesizes natural native Indian speech (Tamil, Tanglish, Hindi, Telugu, Malayalam, Kannada, en-IN)
// via Sarvam AI Bulbul TTS (POST https://api.sarvam.ai/text-to-speech).
export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('agent', async ({ accountId }) => {
      const cfg = await getDecryptedSarvamConfig(accountId);
      if (!cfg) {
        return NextResponse.json(
          { error: 'Add your Sarvam AI API key in Calls → Voice & AI Cloning first.' },
          { status: 400 }
        );
      }

      const body = (await request.json().catch(() => ({}))) as {
        text?: string;
        speaker?: string;
        language?: string;
        model?: string;
      };
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) {
        return NextResponse.json({ error: 'Text is required.' }, { status: 400 });
      }

      const res = await fetch('https://api.sarvam.ai/text-to-speech', {
        method: 'POST',
        headers: {
          'api-subscription-key': cfg.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: text.slice(0, 2000),
          language_code: (body.language || cfg.language || 'ta-IN').trim(),
          model: (body.model || cfg.model || 'bulbul:v3').trim(),
          speaker: (body.speaker || cfg.voice || 'shubh').trim(),
          pace: 1.0,
          speech_sample_rate: 22050,
        }),
        signal: AbortSignal.timeout(25000),
      });

      const json = (await res.json().catch(() => ({}))) as {
        audios?: string[];
        error?: { message?: string } | string;
        message?: string;
      };
      if (!res.ok) {
        const msg =
          (typeof json.error === 'string' ? json.error : json.error?.message) ||
          json.message ||
          `Sarvam AI error (${res.status})`;
        return NextResponse.json({ error: msg }, { status: 400 });
      }

      const b64 = json.audios?.[0];
      if (!b64) {
        return NextResponse.json(
          { error: 'Sarvam AI returned no audio.' },
          { status: 502 }
        );
      }

      const bytes = Buffer.from(b64, 'base64');
      return new NextResponse(bytes, {
        status: 200,
        headers: {
          'Content-Type': 'audio/wav',
          'Cache-Control': 'no-store',
        },
      });
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[voice/sarvam/speak] failed:', message);
    return NextResponse.json({ error: message || 'Internal server error' }, { status: 500 });
  }
}
