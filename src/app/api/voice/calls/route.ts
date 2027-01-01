import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  listVoiceCalls,
  placeMetaWhatsAppCall,
  type CallRoutingMode,
} from '@/lib/voice/whatsapp-calling';

export async function GET(request: Request) {
  try {
    return await withRole('agent', async ({ accountId }) => {
      const url = new URL(request.url);
      const conversationId = url.searchParams.get('conversationId') || undefined;
      const contactId = url.searchParams.get('contactId') || undefined;
      const limit = Number(url.searchParams.get('limit') || 50);
      const calls = await listVoiceCalls(accountId, { conversationId, contactId, limit });
      return NextResponse.json({ calls });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('agent', async ({ accountId, userId }) => {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const toNumber = typeof body.toNumber === 'string' ? body.toNumber.trim() : '';
      if (!toNumber) {
        return NextResponse.json({ error: 'toNumber is required.' }, { status: 400 });
      }
      const handledBy =
        body.handledBy === 'human' || body.handledBy === 'ai' || body.handledBy === 'hybrid'
          ? (body.handledBy as CallRoutingMode)
          : undefined;
      const result = await placeMetaWhatsAppCall(accountId, {
        toNumber,
        message: typeof body.message === 'string' ? body.message : undefined,
        initiatedBy: userId,
        whatsappConfigId:
          typeof body.whatsappConfigId === 'string' ? body.whatsappConfigId : undefined,
        handledBy,
        sdpOffer: typeof body.sdpOffer === 'string' ? body.sdpOffer : undefined,
      });
      const { sdpAnswer, ...call } = result;
      return NextResponse.json({ call, sdpAnswer: sdpAnswer ?? null }, { status: 201 });
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[voice/calls] POST failed:', message);
    if (
      message.includes('Do not call') ||
      message.includes('Valid international') ||
      message.includes('Meta outbound call') ||
      message.includes('No connected WhatsApp')
    ) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    return NextResponse.json({ error: message || 'Internal server error' }, { status: 500 });
  }
}
