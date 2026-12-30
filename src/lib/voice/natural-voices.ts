/** Neural voices the local voice server can speak. English only. */
export const NATURAL_VOICES = [
  { id: 'af_heart', name: 'Heart', lang: 'en-US' },
  { id: 'af_bella', name: 'Bella', lang: 'en-US' },
  { id: 'am_michael', name: 'Michael', lang: 'en-US' },
  { id: 'am_fenrir', name: 'Fenrir', lang: 'en-US' },
  { id: 'bf_emma', name: 'Emma', lang: 'en-GB' },
  { id: 'bm_george', name: 'George', lang: 'en-GB' },
] as const;

const PREFIX = 'natural:';

export const MAX_SPOKEN_CHARS = 400;

export function naturalVoiceURI(id: string) {
  return PREFIX + id;
}

/** The voice id when `uri` names a natural voice that speaks `lang`. */
export function naturalVoiceId(uri: string | null, lang: string) {
  if (!lang.startsWith('en') || !uri?.startsWith(PREFIX)) return null;
  const id = uri.slice(PREFIX.length);
  return NATURAL_VOICES.find((v) => v.id === id)?.id ?? null;
}

/** Speech in a language the on-device voices can't speak, as audio. */
export async function fetchLanguageSpeech(
  text: string,
  tag: string,
  signal?: AbortSignal
): Promise<Blob> {
  const res = await fetch('/api/ai/voice-test/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, lang: tag }),
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.blob();
}

/** Natural speech for `text`. A call token skips the sign-in checks. */
export async function fetchSpeech(
  text: string,
  voice: string,
  signal?: AbortSignal,
  token: string | null = null
): Promise<Blob> {
  const request = (path: string, headers: Record<string, string>) =>
    fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ text, voice }),
      signal,
    });
  let res = token
    ? await request('/api/ai/voice-test/live/speech', { 'X-Callz-Live': token })
    : null;
  if (!res || res.status === 401)
    res = await request('/api/ai/voice-test/speech', {});
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.blob();
}
