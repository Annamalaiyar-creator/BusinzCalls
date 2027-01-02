import { NextResponse } from 'next/server';
import { withRole } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  getCallingSettings,
  updateCallingSettings,
  type CallRoutingMode,
  type NoAgentFallback,
} from '@/lib/voice/whatsapp-calling';

const VALID_ROUTING: CallRoutingMode[] = ['human', 'ai', 'hybrid'];
const VALID_FALLBACK: NoAgentFallback[] = ['ai', 'queue', 'voicemail', 'callback'];

export async function GET() {
  try {
    return await withRole('agent', async ({ accountId }) => {
      const settings = await getCallingSettings(accountId);
      return NextResponse.json({ settings });
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[voice/settings] PUT failed:', message);
    return NextResponse.json({ error: message || 'Internal server error' }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('admin', async ({ accountId }) => {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const routingMode =
        typeof body.routingMode === 'string' && VALID_ROUTING.includes(body.routingMode as CallRoutingMode)
          ? (body.routingMode as CallRoutingMode)
          : undefined;
      const noAgentFallback =
        typeof body.noAgentFallback === 'string' &&
        VALID_FALLBACK.includes(body.noAgentFallback as NoAgentFallback)
          ? (body.noAgentFallback as NoAgentFallback)
          : undefined;

      const voiceAiProvider =
        body.voiceAiProvider === null
          ? null
          : body.voiceAiProvider === 'openai' ||
              body.voiceAiProvider === 'anthropic' ||
              body.voiceAiProvider === 'openai_compatible'
            ? body.voiceAiProvider
            : undefined;

      const settings = await updateCallingSettings(accountId, {
        routingMode,
        noAgentFallback,
        defaultAiAgentId:
          body.defaultAiAgentId === null
            ? null
            : typeof body.defaultAiAgentId === 'string'
              ? body.defaultAiAgentId
              : undefined,
        consentEnabled:
          typeof body.consentEnabled === 'boolean' ? body.consentEnabled : undefined,
        consentText: typeof body.consentText === 'string' ? body.consentText : undefined,
        consentAudioUrl:
          body.consentAudioUrl === null
            ? null
            : typeof body.consentAudioUrl === 'string'
              ? body.consentAudioUrl.trim() || null
              : undefined,
        autoGrantCallbackPermission:
          typeof body.autoGrantCallbackPermission === 'boolean'
            ? body.autoGrantCallbackPermission
            : undefined,
        callInstructions:
          body.callInstructions === null
            ? null
            : typeof body.callInstructions === 'string'
              ? body.callInstructions
              : undefined,
        voiceAiProvider,
        voiceAiModel:
          body.voiceAiModel === null
            ? null
            : typeof body.voiceAiModel === 'string'
              ? body.voiceAiModel.trim() || null
              : undefined,
        voiceAiBaseUrl:
          body.voiceAiBaseUrl === null
            ? null
            : typeof body.voiceAiBaseUrl === 'string'
              ? body.voiceAiBaseUrl.trim() || null
              : undefined,
        voiceAiApiKey:
          body.voiceAiApiKey === null
            ? null
            : typeof body.voiceAiApiKey === 'string' && body.voiceAiApiKey.trim()
              ? body.voiceAiApiKey.trim()
              : undefined,
        elevenLabsApiKey:
          body.elevenLabsApiKey === null
            ? null
            : typeof body.elevenLabsApiKey === 'string' && body.elevenLabsApiKey.trim()
              ? body.elevenLabsApiKey.trim()
              : undefined,
        elevenLabsVoiceId:
          body.elevenLabsVoiceId === null
            ? null
            : typeof body.elevenLabsVoiceId === 'string'
              ? body.elevenLabsVoiceId.trim() || null
              : undefined,
        elevenLabsModelId:
          typeof body.elevenLabsModelId === 'string'
            ? body.elevenLabsModelId.trim() || undefined
            : undefined,
        sarvamApiKey:
          body.sarvamApiKey === null
            ? null
            : typeof body.sarvamApiKey === 'string' && body.sarvamApiKey.trim()
              ? body.sarvamApiKey.trim()
              : undefined,
        sarvamVoice:
          typeof body.sarvamVoice === 'string'
            ? body.sarvamVoice.trim() || undefined
            : undefined,
        sarvamLanguage:
          typeof body.sarvamLanguage === 'string'
            ? body.sarvamLanguage.trim() || undefined
            : undefined,
        sarvamModel:
          typeof body.sarvamModel === 'string'
            ? body.sarvamModel.trim() || undefined
            : undefined,
      });
      return NextResponse.json({ settings });
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[voice/settings] PUT failed:', message);
    return NextResponse.json({ error: message || 'Internal server error' }, { status: 500 });
  }
}
