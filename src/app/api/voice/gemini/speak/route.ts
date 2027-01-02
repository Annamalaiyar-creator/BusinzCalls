import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import {
  GEMINI_VOICES,
  geminiSpeak,
  geminiTanglishToTamilScript,
  resolveGeminiKey,
} from '@/lib/voice/gemini-voice';

export const maxDuration = 60;

// POST /api/voice/gemini/speak
// Body: { text, language?: 'Tanglish' | 'English', voice? }
// Free-tier voice using the account's Gemini key. Tanglish is rewritten into
// colloquial Tamil letters first so it sounds like a native speaker.
export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('agent', async ({ accountId }) =>
      runWithTenantScopeSafe({ accountId }, async () => {
        const body = (await request.json().catch(() => ({}))) as {
          text?: string;
          language?: string;
          voice?: string;
        };
        const text = typeof body.text === 'string' ? body.text.trim().slice(0, 1200) : '';
        if (!text) return NextResponse.json({ error: 'Text is required.' }, { status: 400 });

        const apiKey = await resolveGeminiKey(accountId);
        if (!apiKey) {
          return NextResponse.json(
            { error: 'No Gemini API key found. Add one in AI Agents → Setup or the Key Pool.' },
            { status: 400 }
          );
        }

        const tamil =
          (body.language ?? '').toLowerCase() === 'tanglish' && !/[\u0B80-\u0BFF]/.test(text);
        let spoken = text;
        if (tamil) {
          // If the rewrite fails, still speak the original rather than stay silent.
          spoken = await geminiTanglishToTamilScript(apiKey, text).catch(() => text);
        }
        const voice = (GEMINI_VOICES as readonly string[]).includes(body.voice ?? '')
          ? (body.voice as string)
          : 'Kore';

        try {
          const wav = await geminiSpeak(apiKey, spoken, voice, tamil || /[\u0B80-\u0BFF]/.test(spoken));
          return new NextResponse(new Uint8Array(wav), {
            status: 200,
            headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn('[voice/gemini/speak]', msg);
          return NextResponse.json({ error: `Gemini voice failed: ${msg}` }, { status: 502 });
        }
      })
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
