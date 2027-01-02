import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { query } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import { resolveAiPoolKeysForTask } from '@/lib/ai/key-pool';
import { classifyCallerSpeech } from '@/lib/voice/language';
import { getDecryptedElevenLabsConfig } from '@/lib/voice/whatsapp-calling';

/**
 * Tells Whisper what to expect, so Tamil typed or spoken in English letters
 * is written as it sounds rather than guessed as Hindi or English.
 */
const SPEECH_HINT =
  'Business phone call in India. Speakers use English or Tanglish (casual Tamil written in English letters). Common words: hello, hi, vanakkam, ok, seri, yes, no, illa, venum, konjam, sollu, sollunga, epdi irukinga, enna, evlo, eppo, enga, kekkala, puriyala, thanks, romba nandri, quotation, price, rate, delivery, order, quantity, size, steel, structure, roof, sheet, dispatch, bill, invoice, payment, GST, address, office, call back, WhatsApp, confirm, pannunga.';

function matchWhisperProvider(
  provider: string | null | undefined,
  baseUrl: string | null | undefined,
  apiKey: string
): { endpoint: string; model: string } | null {
  const url = (baseUrl || '').toLowerCase();
  if (url.includes('groq.com') || apiKey.startsWith('gsk_')) {
    return {
      endpoint: 'https://api.groq.com/openai/v1/audio/transcriptions',
      model: 'whisper-large-v3-turbo',
    };
  }
  if (
    provider === 'openai' ||
    url.includes('api.openai.com') ||
    apiKey.startsWith('sk-')
  ) {
    return {
      endpoint: 'https://api.openai.com/v1/audio/transcriptions',
      model: 'whisper-1',
    };
  }
  return null;
}

function sanitizePhoneTranscript(
  rawText: string,
  rawLanguage: string | null | undefined
): { text: string; language: string | null } {
  const trimmed = rawText.trim();
  const cleaned = trimmed.replace(/^[\s.,!?'"-]+|[\s.,!?'"-]+$/g, '');
  // Reject non-Indian/non-Latin scripts (e.g. Chinese/Japanese/Korean/Cyrillic/Arabic)
  // occasionally hallucinated on noisy compressed phone clips.
  const hasUnexpectedScript = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f]/.test(
    cleaned
  );
  const HALLUCINATIONS = new Set([
    '',
    'you',
    'thank you',
    'thanks for watching',
    'thank you for watching',
    'bye',
    'mbc',
    'subtitles by',
  ]);
  const text =
    hasUnexpectedScript ||
    cleaned.length < 2 ||
    HALLUCINATIONS.has(cleaned.toLowerCase())
      ? ''
      : trimmed;
  return {
    text,
    language: text ? (classifyCallerSpeech(text, rawLanguage) ?? null) : null,
  };
}

/**
 * POST /api/ai/voice-test/transcribe  (agent+)
 *
 * Transcribes a recorded browser audio clip using ElevenLabs Scribe (when
 * configured and permitted) with automatic fallback to Groq/OpenAI Whisper.
 */
export async function POST(request: Request) {
  try {
    const { accountId } = await requireRole('agent');
    // Saved keys are read inside the account's tenant scope (see voice-test).
    return await runWithTenantScopeSafe({ accountId }, () =>
      transcribe(request, accountId)
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}

async function transcribe(
  request: Request,
  accountId: string
): Promise<Response> {
  try {
    const form = await request.formData().catch(() => null);
    const file = form?.get('audio');
    if (!(file instanceof File) || file.size === 0) {
      return NextResponse.json(
        { error: 'No audio recording received.' },
        { status: 400 }
      );
    }
    if (file.size > 10 * 1024 * 1024) {
      return NextResponse.json(
        { error: 'Recording is too large (max 10 MB).' },
        { status: 400 }
      );
    }

    // 1. Prefer ElevenLabs Scribe v1 STT when an ElevenLabs key is configured
    //    (handles Indian accents, Tamil, and code-switched Tanglish much better than Whisper).
    const elCfg = await getDecryptedElevenLabsConfig(accountId).catch(() => null);
    let sttWarning: string | null = elCfg?.apiKey
      ? null
      : 'ElevenLabs key not saved — using Whisper for hearing.';
    if (elCfg?.apiKey) {
      try {
        const elForm = new FormData();
        elForm.append('file', file, file.name || 'recording.webm');
        elForm.append('model_id', 'scribe_v1');
        const elRes = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
          method: 'POST',
          headers: { 'xi-api-key': elCfg.apiKey },
          body: elForm,
          signal: AbortSignal.timeout(20000),
        });
        if (elRes.ok) {
          const elData = (await elRes.json().catch(() => ({}))) as {
            text?: string;
            language_code?: string;
          };
          if (typeof elData.text === 'string' && elData.text.trim()) {
            const langMap: Record<string, string> = {
              tam: 'tamil',
              ta: 'tamil',
              eng: 'english',
              en: 'english',
              hin: 'hindi',
              hi: 'hindi',
              tel: 'telugu',
              te: 'telugu',
              mal: 'malayalam',
              ml: 'malayalam',
              kan: 'kannada',
              kn: 'kannada',
            };
            const code = (elData.language_code ?? '').toLowerCase();
            const out = sanitizePhoneTranscript(
              elData.text,
              langMap[code] ?? code
            );
            return NextResponse.json({
              ...out,
              provider: 'elevenlabs',
            });
          }
          sttWarning = 'ElevenLabs heard no speech in this clip.';
        } else {
          const errJson = (await elRes.json().catch(() => ({}))) as {
            detail?: { message?: string; status?: string } | string;
          };
          const detail =
            typeof errJson.detail === 'string'
              ? errJson.detail
              : errJson.detail?.message || errJson.detail?.status || '';
          sttWarning = `ElevenLabs Speech-to-Text failed (${elRes.status})${detail ? `: ${detail}` : ''}`;
          console.warn('[voice/transcribe]', sttWarning);
        }
      } catch (err) {
        sttWarning = `ElevenLabs Speech-to-Text error: ${err instanceof Error ? err.message : String(err)}`;
        console.warn('[voice/transcribe]', sttWarning);
      }
    }

    // 2. Fallback: Groq or OpenAI Whisper from env, ANY ai_configs row, or Multi-Key Pool.
    let apiKey = (process.env.GROQ_API_KEY || '').trim();
    let endpoint = 'https://api.groq.com/openai/v1/audio/transcriptions';
    let model = 'whisper-large-v3-turbo';
    let rowsChecked = 0;

    if (!apiKey) {
      const { rows } = await query<{
        provider: string;
        base_url: string | null;
        api_key: string | null;
      }>(
        `SELECT provider, base_url, api_key
         FROM public.ai_configs
         WHERE account_id = $1 AND COALESCE(api_key, '') <> ''
         ORDER BY is_active DESC, (whatsapp_config_id IS NULL) DESC, updated_at DESC`,
        [accountId]
      ).catch(() => ({ rows: [] }));
      rowsChecked = rows.length;
      for (const r of rows) {
        if (!r.api_key) continue;
        try {
          const decrypted = decrypt(r.api_key).trim();
          const match = matchWhisperProvider(r.provider, r.base_url, decrypted);
          if (match) {
            apiKey = decrypted;
            endpoint = match.endpoint;
            model = match.model;
            break;
          }
        } catch {
          // Skip undecryptable row and continue checking others
        }
      }
    }

    if (!apiKey) {
      const pool = await resolveAiPoolKeysForTask(accountId, 'replies');
      for (const pk of pool) {
        const match = matchWhisperProvider(
          pk.provider,
          pk.baseUrl,
          pk.apiKey.trim()
        );
        if (match) {
          apiKey = pk.apiKey.trim();
          endpoint = match.endpoint;
          model = match.model;
          break;
        }
      }
    }

    if (!apiKey) {
      return NextResponse.json(
        {
          error:
            rowsChecked > 0
              ? 'Your saved AI key could not be decrypted or is not a Groq/OpenAI key. Re-save your Groq API key in AI Agents → Setup.'
              : 'Add a Groq or OpenAI API key in AI Agents → Setup to enable automatic language detection.',
        },
        { status: 400 }
      );
    }

    const upstream = new FormData();
    upstream.append('file', file, file.name || 'recording.webm');
    upstream.append('model', model);
    upstream.append('response_format', 'verbose_json');
    upstream.append('prompt', SPEECH_HINT);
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
        {
          error:
            data.error?.message || `Transcription failed (HTTP ${res.status})`,
        },
        { status: 502 }
      );
    }

    const out = sanitizePhoneTranscript(data.text || '', data.language);
    return NextResponse.json({
      ...out,
      provider: 'whisper',
      sttWarning,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
