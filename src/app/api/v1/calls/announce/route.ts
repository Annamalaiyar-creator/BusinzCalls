import { NextResponse } from 'next/server';
import { requireApiKey } from '@/lib/auth/api-context';
import { ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { placeMetaWhatsAppCall } from '@/lib/voice/whatsapp-calling';

// POST /api/v1/calls/announce
// External REST API to trigger an outbound announcement call (audio URL up to 16 MB or script).
export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request);
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const toNumber =
      typeof body.toNumber === 'string'
        ? body.toNumber.trim()
        : typeof body.to_number === 'string'
          ? body.to_number.trim()
          : '';
    if (!toNumber) {
      return NextResponse.json({ error: 'toNumber is required.' }, { status: 400 });
    }

    const audioUrl = typeof body.audioUrl === 'string' ? body.audioUrl.trim() : null;
    if (audioUrl && !/^https:\/\//i.test(audioUrl)) {
      return NextResponse.json(
        { error: 'audioUrl must be a public https:// URL.' },
        { status: 400 }
      );
    }

    const afterPlayback =
      typeof body.afterPlayback === 'string' ? body.afterPlayback : 'hangup';
    const message =
      typeof body.script === 'string' && body.script.trim()
        ? body.script.trim()
        : audioUrl
          ? `Announcement audio: ${audioUrl}`
          : 'Automated WhatsApp announcement call';

    const call = await placeMetaWhatsAppCall(ctx.accountId, {
      toNumber,
      message,
      handledBy: afterPlayback === 'hangup' ? 'ai' : 'hybrid',
      sdpOffer: typeof body.sdpOffer === 'string' ? body.sdpOffer : undefined,
      callbackMeta: {
        type: 'announcement',
        audioUrl,
        afterPlayback,
        contactName: body.contactName ?? null,
        skill: body.skill ?? null,
        agentConfigId: body.agentConfigId ?? null,
      },
    });

    return ok({ call }, 201);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
