import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { loadAiConfig } from '@/lib/ai/config';
import { resolveAiPoolKeysForTask } from '@/lib/ai/key-pool';
import { streamReply } from '@/lib/ai/stream';
import type { AiConfig } from '@/lib/ai/types';
import {
  getDecryptedElevenLabsConfig,
  getDecryptedVoiceAiConfig,
} from '@/lib/voice/whatsapp-calling';
import {
  geminiSpeak,
  geminiTanglishToTamilScript,
  geminiTranscribe,
  resolveGeminiKey,
} from '@/lib/voice/gemini-voice';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';

export const maxDuration = 60;

interface Check {
  step: string;
  ok: boolean;
  detail: string;
  ms: number;
}

function baseConfig(partial: Pick<AiConfig, 'provider' | 'model' | 'baseUrl' | 'apiKey'>): AiConfig {
  return {
    ...partial,
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    replyMode: 'live',
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
  } as AiConfig;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * POST /api/voice/self-test  (agent+)
 *
 * Runs the full live-call AI pipeline without a phone call:
 *   1. AI brain (same key order the call uses) replies to a Tanglish line
 *   2. ElevenLabs Text-to-Speech speaks a sentence
 *   3. ElevenLabs Speech-to-Text hears that audio back
 * Returns pass/fail with the exact error for each step. Stores nothing.
 */
export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('agent', async ({ accountId }) =>
     runWithTenantScopeSafe({ accountId }, async () => {
      const checks: Check[] = [];
      const timed = async (step: string, fn: () => Promise<string>) => {
        const t0 = Date.now();
        try {
          const detail = await fn();
          checks.push({ step, ok: true, detail, ms: Date.now() - t0 });
          return true;
        } catch (err) {
          checks.push({ step, ok: false, detail: errMsg(err), ms: Date.now() - t0 });
          return false;
        }
      };

      // 1. AI brain — same order as a live call: Dedicated Voice AI Key → Setup → Key Pool.
      await timed('AI brain (reply)', async () => {
        let config: AiConfig | null = null;
        let source = '';
        const voiceAi = await getDecryptedVoiceAiConfig(accountId);
        if (voiceAi) {
          config = baseConfig(voiceAi);
          source = 'Dedicated Voice AI Key';
        } else {
          config = await loadAiConfig(accountId, { requireActive: false }).catch(() => null);
          source = 'AI Agents → Setup';
          if (!config) {
            const pk = (await resolveAiPoolKeysForTask(accountId, 'replies'))[0];
            if (pk) {
              config = baseConfig(pk);
              source = 'Multi-Key Pool';
            }
          }
        }
        if (!config) throw new Error('No AI key found (Voice AI Key, Setup, or Key Pool).');
        let text = '';
        for await (const chunk of streamReply({
          config,
          systemPrompt:
            'You answer business phone calls. Reply in casual Tanglish (Tamil in English letters) in one short sentence.',
          messages: [{ role: 'user', content: 'Hello, epdi irukinga? Quotation venum.' }],
        })) {
          if (chunk.type === 'text' && chunk.text) text += chunk.text;
        }
        text = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
        if (!text) throw new Error(`${source} (${config.model}) returned an empty reply.`);
        return `${source} · ${config.model} → "${text.slice(0, 120)}"`;
      });

      // 2. Self-Hosted Piper TTS + faster-whisper (100% free unlimited, when LOCAL_VOICE_URL is set).
      const localUrl = (process.env.LOCAL_VOICE_URL || '').trim().replace(/\/+$/, '');
      if (localUrl) {
        let localWav: ArrayBuffer | null = null;
        await timed('Self-Hosted voice (Piper TTS)', async () => {
          const r = await fetch(`${localUrl}/speak`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: 'Hello! Calling from VRM Structures. How can I help you today?',
              language: 'en',
            }),
            signal: AbortSignal.timeout(20000),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text().catch(() => '')}`);
          localWav = await r.arrayBuffer();
          return `Piper WAV · ${Math.round(localWav.byteLength / 1024)} KB audio (free unlimited)`;
        });
        await timed('Self-Hosted ears (faster-whisper)', async () => {
          if (!localWav) throw new Error('Skipped: no audio from Piper TTS.');
          const form = new FormData();
          form.append('file', new Blob([localWav], { type: 'audio/wav' }), 'selftest.wav');
          const r = await fetch(`${localUrl}/transcribe`, {
            method: 'POST',
            body: form,
            signal: AbortSignal.timeout(25000),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text().catch(() => '')}`);
          const d = (await r.json().catch(() => ({}))) as { text?: string; language?: string };
          return `Heard (${d.language ?? '?'}): "${(d.text ?? '').trim()}"`;
        });
      }

      // 3 & 4. Gemini voice + hearing (free tier, optional backup when local voice is active).
      const geminiSuffix = localUrl ? ' (backup)' : '';
      const geminiKey = await resolveGeminiKey(accountId).catch(() => null);
      let geminiWav: Buffer | null = null;
      await timed(`Gemini voice (Tanglish → Tamil accent)${geminiSuffix}`, async () => {
        if (!geminiKey) throw new Error('No Gemini API key found in AI Agents → Setup or Key Pool.');
        const tamil = await geminiTanglishToTamilScript(
          geminiKey,
          'Vanakkam! Quotation venum na sollunga, naan help panren.'
        );
        const wav = await geminiSpeak(geminiKey, tamil, 'Kore', true);
        geminiWav = wav;
        return `Spoke "${tamil.slice(0, 80)}" · ${Math.round(wav.byteLength / 1024)} KB audio`;
      });
      await timed(`Gemini ears (hearing)${geminiSuffix}`, async () => {
        if (!geminiKey) throw new Error('No Gemini API key found.');
        if (!geminiWav) throw new Error('Skipped: no audio from the Gemini voice step.');
        const heard = await geminiTranscribe(geminiKey, geminiWav, 'audio/wav');
        if (!heard) throw new Error('Heard nothing.');
        return `Heard: "${heard.slice(0, 120)}"`;
      });

      // 4 & 5. ElevenLabs voice (TTS) and ears (STT) — optional backup.
      const el = await getDecryptedElevenLabsConfig(accountId).catch(() => null);
      let ttsAudio: ArrayBuffer | null = null;
      await timed('ElevenLabs voice (backup)', async () => {
        if (!el?.apiKey) throw new Error('ElevenLabs API key not saved in Calls → Voice & AI Cloning.');
        if (!el.voiceId) throw new Error('No ElevenLabs voice selected. Pick one in Calls → Voice & AI Cloning and Save.');
        const res = await fetch(
          `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(el.voiceId)}`,
          {
            method: 'POST',
            headers: {
              'xi-api-key': el.apiKey,
              'Content-Type': 'application/json',
              Accept: 'audio/mpeg',
            },
            body: JSON.stringify({
              text: 'Hello, quotation venum na sollunga. I can help you.',
              model_id: el.modelId,
            }),
            signal: AbortSignal.timeout(25000),
          }
        );
        if (!res.ok) {
          const j = (await res.json().catch(() => ({}))) as {
            detail?: { message?: string; status?: string } | string;
          };
          const d = typeof j.detail === 'string' ? j.detail : j.detail?.message || j.detail?.status || '';
          throw new Error(`HTTP ${res.status}${d ? `: ${d}` : ''}`);
        }
        ttsAudio = await res.arrayBuffer();
        if (ttsAudio.byteLength < 1000) throw new Error('Returned almost no audio.');
        return `Voice ${el.voiceId} · model ${el.modelId} · ${Math.round(ttsAudio.byteLength / 1024)} KB audio`;
      });

      await timed('ElevenLabs ears (backup)', async () => {
        if (!el?.apiKey) throw new Error('ElevenLabs API key not saved.');
        if (!ttsAudio) throw new Error('Skipped: no audio from the voice step to listen to.');
        const form = new FormData();
        form.append('file', new Blob([ttsAudio], { type: 'audio/mpeg' }), 'selftest.mp3');
        form.append('model_id', 'scribe_v1');
        const res = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
          method: 'POST',
          headers: { 'xi-api-key': el.apiKey },
          body: form,
          signal: AbortSignal.timeout(25000),
        });
        if (!res.ok) {
          const j = (await res.json().catch(() => ({}))) as {
            detail?: { message?: string; status?: string } | string;
          };
          const d = typeof j.detail === 'string' ? j.detail : j.detail?.message || j.detail?.status || '';
          throw new Error(`HTTP ${res.status}${d ? `: ${d}` : ''}`);
        }
        const j = (await res.json().catch(() => ({}))) as { text?: string; language_code?: string };
        if (!j.text?.trim()) throw new Error('Heard nothing.');
        return `Heard (${j.language_code ?? '?'}): "${j.text.trim().slice(0, 120)}"`;
      });

      const required = checks.filter((c) => !c.step.includes('(backup)'));
      return NextResponse.json({
        ok: required.every((c) => c.ok),
        checks,
      });
    }));
  } catch (err) {
    return toErrorResponse(err);
  }
}
