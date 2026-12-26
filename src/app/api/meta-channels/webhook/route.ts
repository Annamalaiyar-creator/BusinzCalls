import { NextResponse } from 'next/server';
import {
  processMetaChannelsWebhook,
  verifyMetaWebhookToken,
} from '@/lib/meta-channels/service';
import {
  parseAppSecrets,
  parseAppSecretsByAppId,
  verifyMetaWebhookSignature,
} from '@/lib/whatsapp/webhook-signature';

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
    const rawBody = await request.text();
    const signature = request.headers.get('x-hub-signature-256');
    const hasAppSecret =
      parseAppSecrets(process.env.META_APP_SECRET).length > 0 ||
      Object.keys(parseAppSecretsByAppId(process.env.META_APP_SECRETS_BY_APP_ID)).length > 0;
    if (hasAppSecret && !verifyMetaWebhookSignature(rawBody, signature)) {
      console.warn('[meta-channels webhook] rejected request with invalid signature');
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
    }

    let payload: unknown = null;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      payload = null;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
    }
    const result = await processMetaChannelsWebhook(payload as Record<string, unknown>);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    console.error('[meta-channels webhook]', err);
    return NextResponse.json({ ok: false }, { status: 200 });
  }
}
