import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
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
    return toErrorResponse(err);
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
      });
      return NextResponse.json({ settings });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
