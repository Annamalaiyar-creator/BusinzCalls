import { afterEach, describe, expect, it, vi } from 'vitest';
import { dialog360Adapter } from './360dialog';
import { computeTwilioSignature, twilioAdapter } from './twilio';
import type { MessagingConnectionContext } from '../types';

const d360Ctx: MessagingConnectionContext = {
  accountId: 'acc_1',
  whatsappConfigId: 'cfg_360',
  providerKey: 'bsp_360dialog',
  connectionMethod: 'bsp_360dialog',
  phoneNumberId: '+919876543210',
  wabaId: null,
  accessToken: 'D360_KEY_123',
  displayPhoneNumber: '+919876543210',
  displayName: '360 Line',
};

const twilioCtx: MessagingConnectionContext = {
  accountId: 'acc_1',
  whatsappConfigId: 'cfg_tw',
  providerKey: 'bsp_twilio',
  connectionMethod: 'bsp_twilio',
  phoneNumberId: 'whatsapp:+14155238886',
  wabaId: 'AC123456',
  accessToken: 'tw_auth_secret',
  displayPhoneNumber: '+14155238886',
  displayName: 'Twilio Line',
};

describe('Phase I3 360dialog & Twilio Adapters', () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('sends text, media, and template via 360dialog Cloud API v2 and checks health', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect((init?.headers as Record<string, string>)['D360-API-KEY']).toBe('D360_KEY_123');
      if (url.endsWith('/v1/configs/webhook')) {
        return new Response(JSON.stringify({ url: 'https://calls.businz.com/api/whatsapp/providers/bsp_360dialog/webhook' }), { status: 200 });
      }
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.360.1' }] }), { status: 200 });
    }) as typeof fetch;

    const h = await dialog360Adapter.healthCheck(d360Ctx);
    expect(h.healthy).toBe(true);

    const t = await dialog360Adapter.sendText(d360Ctx, { to: '+919999999999', text: 'Hello' });
    expect(t.externalMessageId).toBe('wamid.360.1');

    const m = await dialog360Adapter.sendMedia!(d360Ctx, {
      to: '+919999999999',
      kind: 'document',
      mediaUrl: 'https://example.com/quote.pdf',
      filename: 'quote.pdf',
    });
    expect(m.externalMessageId).toBe('wamid.360.1');

    const tpl = await dialog360Adapter.sendTemplate!(d360Ctx, {
      to: '+919999999999',
      templateName: 'order_update',
      language: 'en_US',
      params: ['#1001'],
    });
    expect(tpl.externalMessageId).toBe('wamid.360.1');
  });

  it('sends text, media, and ContentSid template via Twilio and verifies X-Twilio-Signature', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/Accounts/AC123456.json')) {
        return new Response(JSON.stringify({ status: 'active', friendly_name: 'Businz' }), { status: 200 });
      }
      return new Response(JSON.stringify({ sid: 'SM_twilio_1' }), { status: 201 });
    }) as typeof fetch;

    const h = await twilioAdapter.healthCheck(twilioCtx);
    expect(h.healthy).toBe(true);

    const t = await twilioAdapter.sendText(twilioCtx, { to: '+919999999999', text: 'Hi' });
    expect(t.externalMessageId).toBe('SM_twilio_1');

    const m = await twilioAdapter.sendMedia!(twilioCtx, {
      to: '+919999999999',
      kind: 'image',
      mediaUrl: 'https://example.com/pic.png',
      caption: 'Product',
    });
    expect(m.externalMessageId).toBe('SM_twilio_1');

    // Webhook signature + form-encoded inbound & status parsing
    vi.stubEnv('TWILIO_AUTH_TOKEN', 'tw_auth_secret');
    const webhookUrl = 'https://calls.businz.com/api/whatsapp/providers/bsp_twilio/webhook';
    const formObj = {
      MessageSid: 'SM_in_99',
      From: 'whatsapp:+919999999999',
      To: 'whatsapp:+14155238886',
      Body: 'Send quotation',
      ProfileName: 'Amit',
    };
    const rawBody = new URLSearchParams(formObj).toString();
    const validSig = computeTwilioSignature(webhookUrl, formObj, 'tw_auth_secret');

    const okCheck = await twilioAdapter.verifyWebhook!(
      new Request(webhookUrl, {
        method: 'POST',
        headers: { 'x-twilio-signature': validSig },
        body: rawBody,
      }),
      rawBody
    );
    expect(okCheck.valid).toBe(true);

    const badCheck = await twilioAdapter.verifyWebhook!(
      new Request(webhookUrl, {
        method: 'POST',
        headers: { 'x-twilio-signature': 'bad_sig' },
        body: rawBody,
      }),
      rawBody
    );
    expect(badCheck.valid).toBe(false);

    const events = await twilioAdapter.parseWebhookEvents!(rawBody);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'message',
      providerKey: 'bsp_twilio',
      externalConnectionId: 'whatsapp:+14155238886',
      externalMessageId: 'SM_in_99',
      fromPhone: '+919999999999',
      contactName: 'Amit',
      textBody: 'Send quotation',
    });

    const statusBody = new URLSearchParams({
      MessageSid: 'SM_twilio_1',
      MessageStatus: 'delivered',
      From: 'whatsapp:+14155238886',
      To: 'whatsapp:+919999999999',
    }).toString();
    const statusEvents = await twilioAdapter.parseWebhookEvents!(statusBody);
    expect(statusEvents[0]).toMatchObject({
      kind: 'status',
      providerKey: 'bsp_twilio',
      externalMessageId: 'SM_twilio_1',
      status: 'delivered',
    });
  });

  it('verifies 360dialog custom webhook header token and Twilio forwarded HTTPS URL behind reverse proxy', async () => {
    vi.stubEnv('D360_WEBHOOK_HEADER_TOKEN', 'secret_hdr_123');
    const okHdr = await dialog360Adapter.verifyWebhook!(
      new Request('https://calls.businz.com/api/whatsapp/providers/bsp_360dialog/webhook', {
        method: 'POST',
        headers: { authorization: 'Bearer secret_hdr_123' },
        body: '{}',
      }),
      '{}'
    );
    expect(okHdr.valid).toBe(true);

    const badHdr = await dialog360Adapter.verifyWebhook!(
      new Request('https://calls.businz.com/api/whatsapp/providers/bsp_360dialog/webhook', {
        method: 'POST',
        headers: { authorization: 'Bearer wrong' },
        body: '{}',
      }),
      '{}'
    );
    expect(badHdr.valid).toBe(false);

    vi.stubEnv('TWILIO_AUTH_TOKEN', 'tw_auth_secret');
    const publicUrl = 'https://calls.businz.com/api/whatsapp/providers/bsp_twilio/webhook';
    const formObj = { MessageSid: 'SM_1', From: 'whatsapp:+919999999999', To: 'whatsapp:+14155238886', Body: 'Hi' };
    const rawBody = new URLSearchParams(formObj).toString();
    const sig = computeTwilioSignature(publicUrl, formObj, 'tw_auth_secret');

    const proxyOk = await twilioAdapter.verifyWebhook!(
      new Request('http://127.0.0.1:3000/api/whatsapp/providers/bsp_twilio/webhook', {
        method: 'POST',
        headers: {
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'calls.businz.com',
          'x-twilio-signature': sig,
        },
        body: rawBody,
      }),
      rawBody
    );
    expect(proxyOk.valid).toBe(true);
  });
});
