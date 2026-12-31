import { NextResponse } from 'next/server';
import { requireApiKey } from '@/lib/auth/api-context';
import { ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  placeMetaWhatsAppCall,
  type CallRoutingMode,
} from '@/lib/voice/whatsapp-calling';

// POST /api/v1/calls/outbound
// External REST API to trigger an outbound WhatsApp call handled by AI, Human, or Hybrid routing.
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

    const agentType = String(body.agentType ?? body.handledBy ?? 'ai').toLowerCase();
    const handledBy: CallRoutingMode =
      agentType === 'human' || agentType === 'hybrid' ? agentType : 'ai';

    const message =
      typeof body.instructions === 'string' && body.instructions.trim()
        ? body.instructions.trim()
        : typeof body.callerContext === 'string' && body.callerContext.trim()
          ? body.callerContext.trim()
          : 'Automated outbound WhatsApp call';

    const callbackMeta: Record<string, unknown> = {
      agentId: body.agentId ?? null,
      displayName: body.displayName ?? null,
      callerLanguage: body.callerLanguage ?? null,
      variables: body.variables ?? null,
      callBackMeta: body.callBackMeta ?? null,
    };

    const call = await placeMetaWhatsAppCall(ctx.accountId, {
      toNumber,
      message,
      handledBy,
      whatsappConfigId:
        typeof body.fromPhoneNumberId === 'string' ? body.fromPhoneNumberId : undefined,
      sdpOffer: typeof body.sdpOffer === 'string' ? body.sdpOffer : undefined,
      callbackMeta,
    });

    return ok({ call }, 201);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
