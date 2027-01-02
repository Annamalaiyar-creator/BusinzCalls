import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { getDecryptedElevenLabsConfig } from '@/lib/voice/whatsapp-calling';

// POST /api/voice/elevenlabs/speak
// Synthesizes natural multilingual speech (English, Hindi, Tamil, etc.) using ElevenLabs.
export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('agent', async ({ accountId }) => {
      const cfg = await getDecryptedElevenLabsConfig(accountId);
      if (!cfg) {
        return NextResponse.json(
          { error: 'Add your ElevenLabs API key in Calls → Voice & AI first.' },
          { status: 400 }
        );
      }

      const body = (await request.json().catch(() => ({}))) as {
        text?: string;
        voiceId?: string;
        modelId?: string;
      };
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      const voiceId = (typeof body.voiceId === 'string' ? body.voiceId.trim() : '') || cfg.voiceId || '';
      const modelId = (typeof body.modelId === 'string' ? body.modelId.trim() : '') || cfg.modelId;

      if (!text) {
        return NextResponse.json({ error: 'Text is required.' }, { status: 400 });
      }
      if (!voiceId) {
        return NextResponse.json({ error: 'Select a voice first.' }, { status: 400 });
      }

      const res = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
        {
          method: 'POST',
          headers: {
            'xi-api-key': cfg.apiKey,
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg',
          },
          body: JSON.stringify({
            text: text.slice(0, 1000),
            model_id: modelId,
          }),
          signal: AbortSignal.timeout(25000),
        }
      );

      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          detail?: { message?: string } | string;
        };
        const msg =
          typeof errJson.detail === 'string'
            ? errJson.detail
            : errJson.detail?.message || `ElevenLabs synthesis failed (${res.status})`;
        return NextResponse.json({ error: msg }, { status: 400 });
      }

      const bytes = await res.arrayBuffer();
      return new NextResponse(bytes, {
        status: 200,
        headers: {
          'Content-Type': 'audio/mpeg',
          'Cache-Control': 'no-store',
        },
      });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
