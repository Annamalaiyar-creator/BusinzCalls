// Free text-to-speech using Google Translate's public TTS endpoint.
// No API key required. Output is MP3. Intended for generating WhatsApp
// voice notes without a paid TTS provider. Unofficial endpoint — may
// change; callers should handle failures gracefully.

const TTS_ENDPOINT = 'https://translate.google.com/translate_tts';
const MAX_CHUNK = 180;

export function chunkText(text: string, max = MAX_CHUNK): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const chunks: string[] = [];
  // Split on sentence boundaries first, then hard-wrap.
  const sentences = trimmed.split(/(?<=[.!?])\s+/);
  let current = '';
  for (const s of sentences) {
    if ((current + ' ' + s).trim().length <= max) {
      current = (current + ' ' + s).trim();
    } else {
      if (current) chunks.push(current);
      if (s.length <= max) {
        current = s;
      } else {
        // hard wrap
        for (let i = 0; i < s.length; i += max) {
          chunks.push(s.slice(i, i + max));
        }
        current = '';
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export async function synthesizeSpeech(
  text: string,
  lang = 'en'
): Promise<Buffer> {
  const chunks = chunkText(text);
  if (chunks.length === 0) throw new Error('Text is required');

  const buffers: Buffer[] = [];
  for (const chunk of chunks) {
    const url = `${TTS_ENDPOINT}?ie=UTF-8&tl=${encodeURIComponent(
      lang
    )}&client=tw-ob&q=${encodeURIComponent(chunk)}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Referer: 'https://translate.google.com/',
      },
    });
    if (!res.ok) {
      throw new Error(`TTS request failed (${res.status})`);
    }
    const ab = await res.arrayBuffer();
    buffers.push(Buffer.from(ab));
  }
  return Buffer.concat(buffers);
}
