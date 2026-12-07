import { NextResponse } from 'next/server';
import { processInboundIntegrationWebhook } from '@/lib/integrations/inbound-webhooks';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ integrationId: string }> }
) {
  const { integrationId } = await params;
  const rawBody = await request.text();
  const signatureHeader =
    request.headers.get('x-webhook-signature') ??
    request.headers.get('x-hub-signature-256');
  const authHeader = request.headers.get('authorization');
  const timestampHeader = request.headers.get('x-webhook-timestamp');
  const eventIdHeader = request.headers.get('x-webhook-event-id');

  const res = await processInboundIntegrationWebhook({
    integrationId,
    rawBody,
    signatureHeader,
    authHeader,
    timestampHeader,
    eventIdHeader,
  });

  if (!res.ok) {
    return NextResponse.json({ error: res.error }, { status: res.status });
  }
  return NextResponse.json({
    received: true,
    duplicate: res.duplicate === true,
  });
}
