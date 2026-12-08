import crypto from 'node:crypto';
import { withTenantTransaction } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import { evaluateAutomationRulesForInboundEvent } from './automation-rules';

export function verifyHmacSignature(
  rawBody: string,
  secret: string,
  signatureHeader: string | null,
  timestampHeader?: string | null,
  eventIdHeader?: string | null
): boolean {
  if (!secret || !signatureHeader) return false;
  const cleaned = signatureHeader.replace(/^sha256=/i, '').trim();
  if (!/^[0-9a-f]{64}$/i.test(cleaned)) return false;

  const signingInput = timestampHeader
    ? (eventIdHeader ? `${timestampHeader}.${eventIdHeader}.${rawBody}` : `${timestampHeader}.${rawBody}`)
    : rawBody;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(signingInput, 'utf8')
    .digest('hex');

  const a = Buffer.from(cleaned, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function processInboundIntegrationWebhook(params: {
  integrationId: string;
  rawBody: string;
  signatureHeader: string | null;
  authHeader: string | null;
  timestampHeader?: string | null;
  eventIdHeader?: string | null;
}): Promise<{ ok: boolean; status: number; duplicate?: boolean; error?: string }> {
  if (params.timestampHeader) {
    const ts = Number(params.timestampHeader);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 300) {
      return { ok: false, status: 401, error: 'Expired webhook timestamp' };
    }
  }
  // Look up owning account_id safely without exposing cross-tenant info
  const { query } = await import('@/lib/db/pool');
  const { rows: lookupRows } = await query<{
    id: string;
    account_id: string;
    auth_type: string;
    credentials: string | null;
    encrypted_credentials: string | null;
    is_enabled: boolean;
    revoked_at: string | null;
  }>(
    `SELECT id, account_id, auth_type, credentials, encrypted_credentials, is_enabled, revoked_at
     FROM public.integrations
     WHERE id = $1
     LIMIT 1`,
    [params.integrationId]
  );

  const integration = lookupRows[0];
  if (!integration || !integration.is_enabled || integration.revoked_at) {
    return { ok: false, status: 404, error: 'Integration not found or disabled' };
  }

  const { checkCompanyOutboundEligibility } = await import('@/lib/entitlements/service');
  const eligibility = await checkCompanyOutboundEligibility(integration.account_id);
  if (!eligibility.allowed) {
    return { ok: false, status: 403, error: eligibility.reason || 'Company access restricted' };
  }

  let creds: Record<string, unknown> = {};
  const enc = integration.credentials || integration.encrypted_credentials || '';
  if (enc) {
    try {
      creds = JSON.parse(decrypt(enc));
    } catch {
      return { ok: false, status: 500, error: 'Invalid stored webhook secret' };
    }
  }

  const secret =
    (typeof creds.webhook_secret === 'string' && creds.webhook_secret) ||
    (typeof creds.token === 'string' && creds.token) ||
    (typeof creds.api_key === 'string' && creds.api_key) ||
    '';

  if (!secret) {
    return { ok: false, status: 401, error: 'Webhook verification secret not configured' };
  }

  const sigOk = verifyHmacSignature(
    params.rawBody,
    secret,
    params.signatureHeader,
    params.timestampHeader,
    params.eventIdHeader
  );
  const bearerToken = params.authHeader?.startsWith('Bearer ')
    ? params.authHeader.slice(7).trim()
    : '';
  const bearerOk =
    bearerToken.length > 0 &&
    bearerToken.length === secret.length &&
    crypto.timingSafeEqual(Buffer.from(bearerToken), Buffer.from(secret));

  if (!sigOk && !bearerOk) {
    return { ok: false, status: 401, error: 'Invalid webhook signature' };
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(params.rawBody) as Record<string, unknown>;
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON payload' };
  }

  const payloadEventId =
    (typeof payload.event_id === 'string' && payload.event_id.trim()) ||
    (typeof payload.id === 'string' && payload.id.trim()) ||
    '';
  if (params.eventIdHeader && payloadEventId && params.eventIdHeader.trim() !== payloadEventId) {
    return { ok: false, status: 401, error: 'Webhook event ID header mismatch' };
  }
  const externalEventId =
    params.eventIdHeader?.trim() ||
    payloadEventId ||
    crypto.createHash('sha256').update(params.rawBody).digest('hex');

  const eventType =
    (typeof payload.event === 'string' && payload.event.trim()) ||
    (typeof payload.type === 'string' && payload.type.trim()) ||
    'unknown';

  const txResult = await withTenantTransaction({ accountId: integration.account_id }, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO public.integration_inbound_events (
         account_id, integration_id, external_event_id, event_type, payload, status
       ) VALUES ($1, $2, $3, $4, $5::jsonb, 'processed')
       ON CONFLICT (account_id, integration_id, external_event_id) DO NOTHING
       RETURNING id`,
      [
        integration.account_id,
        integration.id,
        externalEventId,
        eventType,
        JSON.stringify(payload),
      ]
    );

    if (rows.length === 0) {
      return { ok: true, status: 200, duplicate: true, eventRowId: null as string | null };
    }
    return { ok: true, status: 200, duplicate: false, eventRowId: rows[0].id };
  });

  if (txResult.ok && !txResult.duplicate && txResult.eventRowId) {
    await evaluateAutomationRulesForInboundEvent({
      accountId: integration.account_id,
      integrationId: integration.id,
      inboundEventId: txResult.eventRowId,
      externalEventId,
      eventType,
      payload,
    });
  }

  return { ok: txResult.ok, status: txResult.status, duplicate: txResult.duplicate };
}
