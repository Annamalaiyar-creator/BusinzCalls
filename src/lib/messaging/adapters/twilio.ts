import crypto from 'node:crypto';
import { runServiceQuery } from '@/lib/db/tenant-query';
import { decrypt } from '@/lib/whatsapp/encryption';
import type {
  MessagingConnectionContext,
  MessagingProviderAdapter,
  NormalizedInboundEvent,
  ProviderCapabilities,
  ProviderHealthResult,
  ProviderMediaSendInput,
  ProviderSendResult,
  ProviderTemplateSendInput,
} from '../types';

function formatTwilioWhatsAppAddress(phoneOrAddress: string): string {
  const trimmed = phoneOrAddress.trim();
  if (trimmed.startsWith('whatsapp:')) return trimmed;
  const digits = trimmed.replace(/[^\d+]/g, '');
  return `whatsapp:${digits.startsWith('+') ? digits : `+${digits}`}`;
}

function stripTwilioWhatsAppPrefix(value: string): string {
  return value.replace(/^whatsapp:/i, '').trim();
}

function resolveTwilioCredentials(ctx: MessagingConnectionContext): {
  accountSid: string;
  authToken: string;
} {
  if (ctx.wabaId && ctx.wabaId.trim()) {
    return { accountSid: ctx.wabaId.trim(), authToken: ctx.accessToken };
  }
  const idx = ctx.accessToken.indexOf(':');
  if (idx > 0) {
    return {
      accountSid: ctx.accessToken.slice(0, idx).trim(),
      authToken: ctx.accessToken.slice(idx + 1).trim(),
    };
  }
  throw new Error('Twilio Account SID (wabaId) and Auth Token are required.');
}

async function twilioPostMessage(
  accountSid: string,
  authToken: string,
  formParams: Record<string, string>
): Promise<string> {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`;
  const basic = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
  const body = new URLSearchParams(formParams);

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  });
  const json = (await res.json().catch(() => ({}))) as {
    sid?: string;
    message?: string;
    code?: number;
  };
  if (!res.ok || !json.sid) {
    throw new Error(json.message || `Twilio API error (${res.status})`);
  }
  return json.sid;
}

function resolveTwilioWebhookUrl(request: Request): string {
  const parsed = new URL(request.url);
  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const forwardedProto =
    request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || 'https';
  if (forwardedHost) {
    return `${forwardedProto}://${forwardedHost}${parsed.pathname}${parsed.search}`;
  }
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL?.trim().replace(/\/+$/, '');
  if (siteUrl && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return `${siteUrl}${parsed.pathname}${parsed.search}`;
  }
  return request.url;
}

export function computeTwilioSignature(
  url: string,
  params: Record<string, string>,
  authToken: string
): string {
  const sortedKeys = Object.keys(params).sort();
  let data = url;
  for (const key of sortedKeys) {
    data += key + (params[key] ?? '');
  }
  return crypto.createHmac('sha1', authToken).update(data).digest('base64');
}

export const TWILIO_CAPABILITIES: ProviderCapabilities = {
  supportsQrPairing: false,
  supportsCloudTemplates: true,
  supportsInteractiveMessages: false,
  supportsMediaSend: true,
  supportsHistorySync: false,
  supportsDeliveryReceipts: true,
  supportsAiAutoReply: true,
  supportsBroadcasts: true,
  supportsWebhookSignature: true,
  requires2faPinOnNewNumber: false,
};

export const twilioAdapter: MessagingProviderAdapter = {
  providerKey: 'bsp_twilio',
  displayName: 'Twilio WhatsApp API',
  capabilities: TWILIO_CAPABILITIES,

  async disconnect(_ctx: MessagingConnectionContext): Promise<void> {
    // Disconnecting in BusinzCalls revokes local active routing without
    // deleting the Twilio Messaging Service or WhatsApp sender.
  },

  async getConnectionStatus(ctx: MessagingConnectionContext): Promise<ProviderHealthResult> {
    return this.healthCheck(ctx);
  },

  async healthCheck(ctx: MessagingConnectionContext): Promise<ProviderHealthResult> {
    const checkedAtIso = new Date().toISOString();
    try {
      const { accountSid, authToken } = resolveTwilioCredentials(ctx);
      const basic = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
      const res = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}.json`,
        {
          method: 'GET',
          headers: { Authorization: `Basic ${basic}` },
        }
      );
      const data = (await res.json().catch(() => ({}))) as {
        status?: string;
        friendly_name?: string;
        message?: string;
      };
      if (!res.ok) {
        throw new Error(data.message || `Twilio account check failed (${res.status})`);
      }
      const active = data.status === 'active';
      return {
        healthy: active,
        connectionState: active ? 'connected' : 'action_required',
        checkedAtIso,
        errorMessage: active ? null : `Twilio account status is "${data.status}".`,
        details: {
          account_status: data.status ?? null,
          friendly_name: data.friendly_name ?? null,
        },
      };
    } catch (err) {
      return {
        healthy: false,
        connectionState: 'action_required',
        checkedAtIso,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  },

  async sendText(
    ctx: MessagingConnectionContext,
    input: { to: string; text: string; replyToMessageId?: string | null }
  ): Promise<ProviderSendResult> {
    const { accountSid, authToken } = resolveTwilioCredentials(ctx);
    const sid = await twilioPostMessage(accountSid, authToken, {
      From: formatTwilioWhatsAppAddress(ctx.phoneNumberId),
      To: formatTwilioWhatsAppAddress(input.to),
      Body: input.text,
    });
    return { externalMessageId: sid };
  },

  async sendMedia(
    ctx: MessagingConnectionContext,
    input: ProviderMediaSendInput
  ): Promise<ProviderSendResult> {
    const { accountSid, authToken } = resolveTwilioCredentials(ctx);
    const params: Record<string, string> = {
      From: formatTwilioWhatsAppAddress(ctx.phoneNumberId),
      To: formatTwilioWhatsAppAddress(input.to),
      MediaUrl: input.mediaUrl,
    };
    if (input.caption) {
      params.Body = input.caption;
    }
    const sid = await twilioPostMessage(accountSid, authToken, params);
    return { externalMessageId: sid };
  },

  async sendTemplate(
    ctx: MessagingConnectionContext,
    input: ProviderTemplateSendInput
  ): Promise<ProviderSendResult> {
    const { accountSid, authToken } = resolveTwilioCredentials(ctx);
    const vars: Record<string, string> = {};
    (input.params ?? []).forEach((val, idx) => {
      vars[String(idx + 1)] = val;
    });
    const params: Record<string, string> = {
      From: formatTwilioWhatsAppAddress(ctx.phoneNumberId),
      To: formatTwilioWhatsAppAddress(input.to),
      ContentSid: input.templateName,
    };
    if (Object.keys(vars).length > 0) {
      params.ContentVariables = JSON.stringify(vars);
    }
    const sid = await twilioPostMessage(accountSid, authToken, params);
    return { externalMessageId: sid };
  },

  async verifyWebhook(
    request: Request,
    rawBody: string
  ): Promise<{ valid: boolean; reason?: string }> {
    const signature = request.headers.get('x-twilio-signature');
    if (!signature) {
      return { valid: false, reason: 'missing_twilio_signature' };
    }

    const search = new URLSearchParams(rawBody);
    const params: Record<string, string> = {};
    for (const [k, v] of search.entries()) {
      params[k] = v;
    }

    const accountSid = params.AccountSid?.trim() || '';
    const toAddr = params.To?.trim() || '';
    const fromAddr = params.From?.trim() || '';
    const senderKey =
      params.MessageStatus || params.SmsStatus ? fromAddr || toAddr : toAddr;

    // Resolve per-connection Twilio auth token & verify sender ownership when possible
    let authToken = process.env.TWILIO_AUTH_TOKEN?.trim() || '';
    if (senderKey) {
      try {
        const { rows } = await runServiceQuery<{
          waba_id: string | null;
          access_token: string;
        }>(
          'webhook',
          `SELECT waba_id, access_token
           FROM public.lookup_whatsapp_config_for_webhook('bsp_twilio', $1)`,
          [formatTwilioWhatsAppAddress(senderKey)]
        );
        const cfg = rows[0];
        if (cfg) {
          if (accountSid && cfg.waba_id && cfg.waba_id !== accountSid) {
            return { valid: false, reason: 'twilio_account_sid_mismatch' };
          }
          const decrypted = decrypt(cfg.access_token);
          if (decrypted) authToken = decrypted;
        }
      } catch {
        // Fallback to TWILIO_AUTH_TOKEN in unit-test environments without DB
      }
    }

    if (!authToken) {
      return { valid: false, reason: 'TWILIO_AUTH_TOKEN is not configured.' };
    }

    const expectedUrl = resolveTwilioWebhookUrl(request);
    const expected = computeTwilioSignature(expectedUrl, params, authToken);
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, reason: 'invalid_twilio_signature' };
    }
    return { valid: true };
  },

  async parseWebhookEvents(rawBody: string): Promise<NormalizedInboundEvent[]> {
    const search = new URLSearchParams(rawBody);
    const messageSid = search.get('MessageSid') || search.get('SmsSid') || '';
    if (!messageSid) return [];

    const smsStatus = (search.get('MessageStatus') || search.get('SmsStatus') || '').toLowerCase();
    const toRaw = search.get('To') || '';
    const fromRaw = search.get('From') || '';
    const body = search.get('Body');
    const profileName = search.get('ProfileName');
    const mediaUrl = search.get('MediaUrl0');
    const mediaType = search.get('MediaContentType0');

    // Status callback vs inbound message
    if (
      smsStatus === 'sent' ||
      smsStatus === 'delivered' ||
      smsStatus === 'read' ||
      smsStatus === 'failed' ||
      smsStatus === 'undelivered'
    ) {
      return [
        {
          kind: 'status',
          providerKey: 'bsp_twilio',
          externalConnectionId: formatTwilioWhatsAppAddress(fromRaw || toRaw),
          externalMessageId: messageSid,
          status: smsStatus === 'undelivered' ? 'failed' : smsStatus,
          statusAtIso: new Date().toISOString(),
          errorCode: search.get('ErrorCode') ? Number(search.get('ErrorCode')) : null,
          errorTitle: search.get('ErrorMessage') ?? null,
        },
      ];
    }

    if (!fromRaw) return [];

    let contentType: 'text' | 'image' | 'video' | 'audio' | 'document' = 'text';
    if (mediaUrl && mediaType) {
      if (mediaType.startsWith('image/')) contentType = 'image';
      else if (mediaType.startsWith('video/')) contentType = 'video';
      else if (mediaType.startsWith('audio/')) contentType = 'audio';
      else contentType = 'document';
    }

    return [
      {
        kind: 'message',
        providerKey: 'bsp_twilio',
        externalConnectionId: formatTwilioWhatsAppAddress(toRaw),
        externalMessageId: messageSid,
        fromPhone: stripTwilioWhatsAppPrefix(fromRaw),
        fromExternalUserId: stripTwilioWhatsAppPrefix(fromRaw),
        contactName: profileName || null,
        timestampIso: new Date().toISOString(),
        contentType,
        textBody: body ?? null,
        mediaUrl: mediaUrl ?? null,
        mediaMimeType: mediaType ?? null,
      },
    ];
  },
};
