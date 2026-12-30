import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { loadAiConfig } from '@/lib/ai/config';
import { resolveAiPoolKeysForTask } from '@/lib/ai/key-pool';

/**
 * POST /api/ai/voice-test/transcribe  (agent+)
 *
 * Transcribes a recorded browser audio clip using Groq Whisper
 * (`whisper-large-v3-turbo`) with NO forced language so Tamil, Hindi,
 * Telugu, Malayalam, Kannada, English, etc. are auto-detected — and
 * works in Brave / Firefox / Chrome / Edge / Safari alike.
 */
export async function POST(request: Request) {
  try {
    const { accountId } = await requireRole('agent');

    const form = await request.formData().catch(() => null);
    const file = form?.get('audio');
    if (!(file instanceof File) || file.size === 0) {
      return NextResponse.json({ error: 'No audio recording received.' }, { status: 400 });
    }
    if (file.size > 10 * 1024 * 1024) {
      return NextResponse.json({ error: 'Recording is too large (max 10 MB).' }, { status: 400 });
    }

    // Resolve Groq API key from saved AI config, Multi-Key Pool, or env.
    let apiKey = (process.env.GROQ_API_KEY || '').trim();
    let endpoint = 'https://api.groq.com/openai/v1/audio/transcriptions';
    let model = 'whisper-large-v3-turbo';

    if (!apiKey) {
      const saved = await loadAiConfig(accountId, { requireActive: false }).catch(() => null);
      if (saved?.baseUrl?.includes('api.groq.com') && saved.apiKey) {
        apiKey = saved.apiKey;
      } else if (saved?.provider === 'openai' && saved.apiKey) {
        apiKey = saved.apiKey;
        endpoint = 'https://api.openai.com/v1/audio/transcriptions';
        model = 'whisper-1';
      }
    }

    if (!apiKey) {
      const pool = await resolveAiPoolKeysForTask(accountId, 'replies');
      const groqKey = pool.find((k) => k.baseUrl?.includes('api.groq.com') && k.apiKey);
      const oaiKey = pool.find((k) => k.provider === 'openai' && k.apiKey);
      if (groqKey) {
        apiKey = groqKey.apiKey;
      } else if (oaiKey) {
        apiKey = oaiKey.apiKey;
        endpoint = 'https://api.openai.com/v1/audio/transcriptions';
        model = 'whisper-1';
      }
    }

    if (!apiKey) {
      return NextResponse.json(
        { error: 'Add a Groq or OpenAI API key in AI Agents → Setup to enable automatic language detection.' },
        { status: 400 }
      );
    }

    const upstream = new FormData();
    upstream.append('file', file, file.name || 'recording.webm');
    upstream.append('model', model);
    upstream.append('response_format', 'verbose_json');
    // Intentionally omit `language` so Whisper auto-detects the spoken language.

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: upstream,
      signal: AbortSignal.timeout(25000),
    });

    const data = (await res.json().catch(() => ({}))) as {
      text?: string;
      language?: string;
      error?: { message?: string };
    };

    if (!res.ok) {
      return NextResponse.json(
        { error: data.error?.message || `Transcription failed (HTTP ${res.status})` },
        { status: 502 }
      );
    }

    return NextResponse.json({
      text: (data.text || '').trim(),
      language: (data.language || '').trim() || null,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
