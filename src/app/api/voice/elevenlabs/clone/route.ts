import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { getDecryptedElevenLabsConfig } from '@/lib/voice/whatsapp-calling';

// POST /api/voice/elevenlabs/clone
// Instant Voice Cloning via ElevenLabs API (POST /v1/voices/add).
export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('admin', async ({ accountId }) => {
      const cfg = await getDecryptedElevenLabsConfig(accountId);
      if (!cfg) {
        return NextResponse.json(
          { error: 'Add your ElevenLabs API key in Calls → Voice & AI first.' },
          { status: 400 }
        );
      }

      const form = await request.formData().catch(() => null);
      const name = String(form?.get('name') ?? '').trim();
      const description = String(form?.get('description') ?? '').trim();
      const sample = form?.get('sample');

      if (!name) {
        return NextResponse.json({ error: 'Voice name is required.' }, { status: 400 });
      }
      if (!(sample instanceof File) || sample.size === 0) {
        return NextResponse.json(
          { error: 'Upload a clear audio sample (MP3/WAV/M4A, 10–30s).' },
          { status: 400 }
        );
      }
      if (sample.size > 16 * 1024 * 1024) {
        return NextResponse.json(
          { error: 'Audio sample must be 16 MB or smaller.' },
          { status: 400 }
        );
      }

      const upstream = new FormData();
      upstream.append('name', name);
      if (description) upstream.append('description', description);
      upstream.append('files', sample, sample.name || 'sample.mp3');

      const res = await fetch('https://api.elevenlabs.io/v1/voices/add', {
        method: 'POST',
        headers: { 'xi-api-key': cfg.apiKey },
        body: upstream,
        signal: AbortSignal.timeout(45000),
      });

      const json = (await res.json().catch(() => ({}))) as {
        voice_id?: string;
        detail?: { message?: string } | string;
      };
      if (!res.ok || !json.voice_id) {
        const detailMsg =
          typeof json.detail === 'string'
            ? json.detail
            : json.detail?.message || `Voice cloning failed (${res.status})`;
        return NextResponse.json({ error: detailMsg }, { status: 400 });
      }

      return NextResponse.json({
        success: true,
        voiceId: json.voice_id,
        name,
      });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
