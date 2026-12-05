import crypto from 'node:crypto';
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive';
import { verifyMetaWebhookSignatureWithDetails } from '@/lib/whatsapp/webhook-signature';
import { metaCloudAdapter } from './meta-cloud';
import type {
  MessagingConnectionContext,
  MessagingProviderAdapter,
  NormalizedInboundEvent,
  ProviderCapabilities,
  ProviderHealthResult,
  ProviderInteractiveSendInput,
  ProviderMediaSendInput,
  ProviderSendResult,
  ProviderTemplateSendInput,
} from '../types';

const DEFAULT_D360_API_BASE = 'https://waba-v2.360dialog.io';

function getD360BaseUrl(): string {
  return (process.env.D360_API_BASE?.trim() || DEFAULT_D360_API_BASE).replace(/\/+$/, '');
}

async function d360Request(
  apiKey: string,
  path: string,
  init?: RequestInit
): Promise<Record<string, unknown>> {
  const res = await fetch(`${getD360BaseUrl()}${path}`, {
    ...init,
    headers: {
      'D360-API-KEY': apiKey,
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const errObj = data.error as { message?: string } | undefined;
    throw new Error(errObj?.message || `360dialog API error (${res.status})`);
  }
  return data;
}

function extractD360MessageId(data: Record<string, unknown>): string {
  const msgs = data.messages as Array<{ id?: string }> | undefined;
  const id = msgs?.[0]?.id;
  if (!id) {
    throw new Error('360dialog API did not return a message ID.');
  }
  return id;
}

export const D360_CAPABILITIES: ProviderCapabilities = {
  supportsQrPairing: false,
  supportsCloudTemplates: true,
  supportsInteractiveMessages: true,
  supportsMediaSend: true,
  supportsHistorySync: false,
  supportsDeliveryReceipts: true,
  supportsAiAutoReply: true,
  supportsBroadcasts: true,
  supportsWebhookSignature: true,
  requires2faPinOnNewNumber: false,
};

export const dialog360Adapter: MessagingProviderAdapter = {
  providerKey: 'bsp_360dialog',
  displayName: '360dialog WhatsApp Cloud API',
  capabilities: D360_CAPABILITIES,

  async disconnect(_ctx: MessagingConnectionContext): Promise<void> {
    // Disconnecting in BusinzCalls revokes local active routing without
    // cancelling the client's 360dialog channel subscription.
  },

  async getConnectionStatus(ctx: MessagingConnectionContext): Promise<ProviderHealthResult> {
    return this.healthCheck(ctx);
  },

  async healthCheck(ctx: MessagingConnectionContext): Promise<ProviderHealthResult> {
    const checkedAtIso = new Date().toISOString();
    try {
      const info = await d360Request(ctx.accessToken, '/v1/configs/webhook', {
        method: 'GET',
      });
      return {
        healthy: true,
        connectionState: 'connected',
        checkedAtIso,
        details: {
          webhook_url: info.url ?? null,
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
    const body: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: input.to.replace(/^\+/, ''),
      type: 'text',
      text: { body: input.text },
    };
    if (input.replyToMessageId) {
      body.context = { message_id: input.replyToMessageId };
    }
    const data = await d360Request(ctx.accessToken, '/messages', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return { externalMessageId: extractD360MessageId(data) };
  },

  async sendMedia(
    ctx: MessagingConnectionContext,
    input: ProviderMediaSendInput
  ): Promise<ProviderSendResult> {
    const mediaObj: Record<string, unknown> = { link: input.mediaUrl };
    if (input.caption && input.kind !== 'audio') mediaObj.caption = input.caption;
    if (input.filename && input.kind === 'document') mediaObj.filename = input.filename;

    const body: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: input.to.replace(/^\+/, ''),
      type: input.kind,
      [input.kind]: mediaObj,
    };
    if (input.replyToMessageId) {
      body.context = { message_id: input.replyToMessageId };
    }
    const data = await d360Request(ctx.accessToken, '/messages', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return { externalMessageId: extractD360MessageId(data) };
  },

  async sendTemplate(
    ctx: MessagingConnectionContext,
    input: ProviderTemplateSendInput
  ): Promise<ProviderSendResult> {
    const templatePayload: Record<string, unknown> = {
      name: input.templateName,
      language: { code: input.language || 'en_US' },
    };
    if (input.components && input.components.length > 0) {
      templatePayload.components = input.components;
    } else if (input.params && input.params.length > 0) {
      templatePayload.components = [
        {
          type: 'body',
          parameters: input.params.map((text) => ({ type: 'text', text })),
        },
      ];
    }

    const body: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: input.to.replace(/^\+/, ''),
      type: 'template',
      template: templatePayload,
    };
    if (input.replyToMessageId) {
      body.context = { message_id: input.replyToMessageId };
    }
    const data = await d360Request(ctx.accessToken, '/messages', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return { externalMessageId: extractD360MessageId(data) };
  },

  async sendInteractive(
    ctx: MessagingConnectionContext,
    input: ProviderInteractiveSendInput
  ): Promise<ProviderSendResult> {
    const payload = input.payload as unknown as InteractiveMessagePayload;
    const interactive: Record<string, unknown> =
      payload.kind === 'buttons'
        ? {
            type: 'button',
            body: { text: payload.body },
            ...(payload.header ? { header: { type: 'text', text: payload.header } } : {}),
            ...(payload.footer ? { footer: { text: payload.footer } } : {}),
            action: {
              buttons: payload.buttons.map((b) => ({
                type: 'reply',
                reply: { id: b.id, title: b.title },
              })),
            },
          }
        : {
            type: 'list',
            body: { text: payload.body },
            ...(payload.header ? { header: { type: 'text', text: payload.header } } : {}),
            ...(payload.footer ? { footer: { text: payload.footer } } : {}),
            action: {
              button: payload.button_label,
              sections: payload.sections,
            },
          };

    const body: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: input.to.replace(/^\+/, ''),
      type: 'interactive',
      interactive,
    };
    if (input.replyToMessageId) {
      body.context = { message_id: input.replyToMessageId };
    }
    const data = await d360Request(ctx.accessToken, '/messages', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return { externalMessageId: extractD360MessageId(data) };
  },

  async verifyWebhook(
    request: Request,
    rawBody: string
  ): Promise<{ valid: boolean; reason?: string }> {
    const d360Secret = process.env.D360_WEBHOOK_SECRET?.trim();
    const d360Sig = request.headers.get('x-360dialog-signature');
    if (d360Secret) {
      if (!d360Sig) {
        return { valid: false, reason: 'missing_360dialog_signature' };
      }
      const expected = crypto
        .createHmac('sha256', d360Secret)
        .update(rawBody)
        .digest('hex');
      const provided = d360Sig.replace(/^sha256=/, '');
      const a = Buffer.from(expected, 'utf8');
      const b = Buffer.from(provided, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return { valid: false, reason: 'invalid_360dialog_signature' };
      }
      return { valid: true };
    }

    // 360dialog also supports custom headers configured via POST /v1/configs/webhook
    const customToken = process.env.D360_WEBHOOK_HEADER_TOKEN?.trim();
    if (customToken) {
      const authHeader = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() || '';
      const secretHeader = request.headers.get('x-webhook-secret')?.trim() || '';
      const presented = secretHeader || authHeader;
      if (!presented) {
        return { valid: false, reason: 'missing_360dialog_header_token' };
      }
      const a = crypto.createHash('sha256').update(customToken).digest();
      const b = crypto.createHash('sha256').update(presented).digest();
      if (!crypto.timingSafeEqual(a, b)) {
        return { valid: false, reason: 'invalid_360dialog_header_token' };
      }
      return { valid: true };
    }

    const metaSig = request.headers.get('x-hub-signature-256');
    if (metaSig) {
      const res = verifyMetaWebhookSignatureWithDetails(rawBody, metaSig);
      return {
        valid: res.valid,
        reason: res.valid ? undefined : 'invalid_meta_signature',
      };
    }

    return {
      valid: false,
      reason: 'D360_WEBHOOK_SECRET or D360_WEBHOOK_HEADER_TOKEN is not configured.',
    };
  },

  async parseWebhookEvents(rawBody: string): Promise<NormalizedInboundEvent[]> {
    const events = await metaCloudAdapter.parseWebhookEvents!(rawBody);
    return events.map((ev) => ({ ...ev, providerKey: 'bsp_360dialog' }));
  },
};
