import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { getDecryptedElevenLabsConfig } from '@/lib/voice/whatsapp-calling';

// GET /api/voice/elevenlabs/voices
// Returns all voices from the account's ElevenLabs library (prebuilt + cloned).
export async function GET() {
  try {
    return await withRole('agent', async ({ accountId }) => {
      const cfg = await getDecryptedElevenLabsConfig(accountId);
      if (!cfg) {
        return NextResponse.json(
          { error: 'Add your ElevenLabs API key in Calls → Voice & AI first.' },
          { status: 400 }
        );
      }

      const res = await fetch('https://api.elevenlabs.io/v1/voices', {
        headers: { 'xi-api-key': cfg.apiKey },
        signal: AbortSignal.timeout(15000),
      });
      const json = (await res.json().catch(() => ({}))) as {
        voices?: {
          voice_id: string;
          name: string;
          category?: string;
          labels?: Record<string, string>;
          preview_url?: string;
        }[];
        detail?: { message?: string } | string;
      };
      if (!res.ok) {
        const detailMsg =
          typeof json.detail === 'string'
            ? json.detail
            : json.detail?.message || `ElevenLabs error (${res.status})`;
        return NextResponse.json({ error: detailMsg }, { status: 400 });
      }

      const voices = (json.voices ?? []).map((v) => ({
        id: v.voice_id,
        name: v.name,
        category: v.category || 'premade',
        labels: v.labels ?? {},
        previewUrl: v.preview_url ?? null,
      }));
      return NextResponse.json({ voices, selectedVoiceId: cfg.voiceId });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
