import { NextResponse } from 'next/server';
import {
  processMetaChannelsWebhook,
  verifyMetaWebhookToken,
} from '@/lib/meta-channels/service';

export async function GET(request: Request) {
  const url = new URL(request.url);
  const mode = url.searchParams.get('hub.mode');
  const token = url.searchParams.get('hub.verify_token') ?? '';
  const challenge = url.searchParams.get('hub.challenge') ?? '';

  if (mode === 'subscribe' && (await verifyMetaWebhookToken(token))) {
    return new NextResponse(challenge, { status: 200 });
  }
  return NextResponse.json({ error: 'Verification failed' }, { status: 403 });
}

export async function POST(request: Request) {
  try {
    const payload = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!payload || typeof payload !== 'object') {
      return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
    }
    const result = await processMetaChannelsWebhook(payload);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    console.error('[meta-channels webhook]', err);
    return NextResponse.json({ ok: false }, { status: 200 });
  }
}
