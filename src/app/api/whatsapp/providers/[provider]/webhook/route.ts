import { NextResponse } from 'next/server';
import {
  ensureProvidersRegistered,
  getRegisteredProviderAdapter,
  isMockQrAllowedByEnvironment,
  type ProviderKey,
} from '@/lib/messaging';
import { processNormalizedInboundEvents } from '@/lib/messaging/inbound-pipeline';

export async function POST(
  request: Request,
  context: { params: Promise<{ provider: string }> }
) {
  const { provider } = await context.params;
  const providerKey = provider.trim() as ProviderKey;

  if (providerKey === 'mock_qr' && !isMockQrAllowedByEnvironment()) {
    return NextResponse.json(
      { error: 'Mock QR webhook is disabled outside development/test.' },
      { status: 403 }
    );
  }

  ensureProvidersRegistered();
  const adapter = getRegisteredProviderAdapter(providerKey);
  if (!adapter || !adapter.parseWebhookEvents) {
    return NextResponse.json(
      { error: `Provider "${providerKey}" does not support webhook ingestion.` },
      { status: 404 }
    );
  }

  const rawBody = await request.text();
  if (adapter.capabilities.supportsWebhookSignature) {
    if (!adapter.verifyWebhook) {
      return NextResponse.json(
        { error: 'Provider signature verification is not implemented.' },
        { status: 500 }
      );
    }
    const sigCheck = await adapter.verifyWebhook(request, rawBody);
    if (!sigCheck.valid) {
      return NextResponse.json(
        { error: sigCheck.reason || 'Invalid webhook signature.' },
        { status: 401 }
      );
    }
  }

  const events = await adapter.parseWebhookEvents(rawBody);
  const summary = await processNormalizedInboundEvents(events);
  return NextResponse.json({ ok: true, ...summary });
}
