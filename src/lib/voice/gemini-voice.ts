/**
 * Free-tier voice for live calls using the account's existing Gemini API key:
 *   - hearing: Gemini audio understanding → English / Tanglish (English letters)
 *   - voice:   Gemini TTS, with Tanglish rewritten into Tamil letters first so
 *              the voice sounds like a local Tamil speaker, not an English
 *              speaker reading romanised Tamil.
 * Uses only the official Gemini API (generativelanguage.googleapis.com).
 */
import { query } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import { resolveAiPoolKeysForTask } from '@/lib/ai/key-pool';
import { getDecryptedVoiceAiConfig } from '@/lib/voice/whatsapp-calling';

const API = 'https://generativelanguage.googleapis.com/v1beta/models';

/** Fast text/audio models, tried in order until one answers. */
const TEXT_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
/** TTS models, tried in order until one answers. */
const TTS_MODELS = ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts', 'gemini-3.1-flash-tts-preview'];

export const GEMINI_VOICES = ['Kore', 'Aoede', 'Leda', 'Puck', 'Charon', 'Fenrir', 'Orus'] as const;

function isGeminiKey(baseUrl: string | null | undefined, apiKey: string): boolean {
  return (baseUrl ?? '').includes('googleapis.com') || apiKey.startsWith('AIza');
}

/** The account's Gemini key: Dedicated Voice AI Key → AI Setup → Key Pool → env. */
export async function resolveGeminiKey(accountId: string): Promise<string | null> {
  const voiceAi = await getDecryptedVoiceAiConfig(accountId).catch(() => null);
  if (voiceAi && isGeminiKey(voiceAi.baseUrl, voiceAi.apiKey)) return voiceAi.apiKey.trim();

  const { rows } = await query<{ base_url: string | null; api_key: string | null }>(
    `SELECT base_url, api_key FROM public.ai_configs
     WHERE account_id = $1 AND COALESCE(api_key, '') <> ''
     ORDER BY is_active DESC, updated_at DESC`,
    [accountId]
  ).catch(() => ({ rows: [] as { base_url: string | null; api_key: string | null }[] }));
  for (const r of rows) {
    try {
      const k = decrypt(r.api_key ?? '').trim();
      if (isGeminiKey(r.base_url, k)) return k;
    } catch {
      // skip
    }
  }

  for (const task of [undefined, 'replies', 'routing', 'outreach'] as const) {
    const pool = await resolveAiPoolKeysForTask(accountId, task).catch(() => []);
    for (const pk of pool) {
      if (isGeminiKey(pk.baseUrl, pk.apiKey.trim())) return pk.apiKey.trim();
    }
  }
  const envKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  return envKey || null;
}

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType?: string; data?: string };
  inline_data?: { mime_type?: string; data?: string };
}

async function callGemini(
  apiKey: string,
  model: string,
  body: unknown,
  timeoutMs: number
): Promise<GeminiPart[]> {
  const res = await fetch(`${API}/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = (await res.json().catch(() => ({}))) as {
    candidates?: { content?: { parts?: GeminiPart[] } }[];
    error?: { message?: string; status?: string };
  };
  if (!res.ok) {
    throw new Error(`${model}: ${json.error?.message || json.error?.status || `HTTP ${res.status}`}`);
  }
  return json.candidates?.[0]?.content?.parts ?? [];
}

async function firstWorking<T>(
  models: readonly string[],
  run: (model: string) => Promise<T>
): Promise<T> {
  const errors: string[] = [];
  for (const m of models) {
    try {
      return await run(m);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(msg);
      // Bad key / quota: other models will fail the same way.
      if (/API key|PERMISSION_DENIED|quota|RESOURCE_EXHAUSTED|429/i.test(msg)) break;
    }
  }
  throw new Error(errors.join(' | ') || 'Gemini request failed.');
}

const HEAR_PROMPT = `Transcribe this short business phone-call audio from India.
The caller speaks English or Tanglish (casual spoken Tamil mixed with English).
Rules:
- Write English words in English.
- Write Tamil words in English letters the way people type Tanglish (e.g. "epdi irukinga", "quotation venum", "evlo aagum", "seri", "illa").
- Never use Tamil script, Hindi, Malayalam or any other language or script.
- Output ONLY the words spoken. If there is no clear speech, output nothing.`;

/** Hear one caller turn. Returns English / Tanglish in English letters. */
export async function geminiTranscribe(
  apiKey: string,
  audio: Buffer,
  mimeType: string
): Promise<string> {
  const mime = (mimeType || 'audio/webm').split(';')[0];
  return firstWorking(TEXT_MODELS, async (model) => {
    const parts = await callGemini(
      apiKey,
      model,
      {
        contents: [
          {
            role: 'user',
            parts: [
              { inline_data: { mime_type: mime, data: audio.toString('base64') } },
              { text: HEAR_PROMPT },
            ],
          },
        ],
        generationConfig: { temperature: 0 },
      },
      20000
    );
    return parts.map((p) => p.text ?? '').join('').trim();
  });
}

const SPEAK_PROMPT = `Rewrite this casual Tanglish phone reply so a Tamil voice can read it naturally.
- Write EVERY Tamil word in Tamil script exactly as people SPEAK in Chennai, including short words like evlo (எவ்ளோ), venum (வேணும்), seri (சரி), illa (இல்ல), sollunga (சொல்லுங்க). Never formal/literary Tamil.
- Keep English words (quotation, price, delivery, order, team, OK, etc.) and all numbers in English letters/digits.
- Keep the meaning and length the same. Output ONLY the rewritten sentence.`;

/** Tanglish (English letters) → colloquial Tamil script for the voice. */
export async function geminiTanglishToTamilScript(apiKey: string, text: string): Promise<string> {
  return firstWorking(TEXT_MODELS, async (model) => {
    const parts = await callGemini(
      apiKey,
      model,
      {
        contents: [{ role: 'user', parts: [{ text: `${SPEAK_PROMPT}\n\nReply: ${text}` }] }],
        generationConfig: { temperature: 0.2 },
      },
      12000
    );
    const out = parts.map((p) => p.text ?? '').join('').trim();
    if (!out) throw new Error(`${model}: empty rewrite`);
    return out;
  });
}

function wrapPcmAsWav(pcm: Buffer, sampleRate = 24000): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Speak a sentence with Gemini TTS. Returns a playable WAV file. */
export async function geminiSpeak(
  apiKey: string,
  text: string,
  voiceName: string,
  _tamil: boolean
): Promise<Buffer> {
  // Gemini 3.8 TTS reads `text` verbatim, so never prefix style instructions.
  return firstWorking(TTS_MODELS, async (model) => {
    const parts = await callGemini(
      apiKey,
      model,
      {
        contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
        },
      },
      25000
    );
    const audioPart = parts.find((p) => p.inlineData?.data || p.inline_data?.data);
    const b64 = audioPart?.inlineData?.data ?? audioPart?.inline_data?.data;
    if (!b64) throw new Error(`${model}: no audio returned`);
    const mime = audioPart?.inlineData?.mimeType ?? audioPart?.inline_data?.mime_type ?? '';
    const bytes = Buffer.from(b64, 'base64');
    if (bytes.subarray(0, 4).toString('ascii') === 'RIFF') return bytes;
    const rate = Number(/rate=(\d+)/.exec(mime)?.[1] ?? 24000) || 24000;
    return wrapPcmAsWav(bytes, rate);
  });
}
