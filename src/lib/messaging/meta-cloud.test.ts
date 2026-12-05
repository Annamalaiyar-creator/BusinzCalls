import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendTextMessage: vi.fn(async () => ({ messageId: 'wamid.text.1' })),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid.media.1' })),
  sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid.tpl.1' })),
  sendInteractiveButtons: vi.fn(async () => ({ messageId: 'wamid.btn.1' })),
  sendInteractiveList: vi.fn(async () => ({ messageId: 'wamid.list.1' })),
  verifyPhoneNumber: vi.fn(async () => ({
    id: 'pn_1',
    verified_name: 'BusinzCalls',
    display_phone_number: '+91 90000 00001',
    quality_rating: 'GREEN',
  })),
}));

vi.mock('@/lib/whatsapp/meta-api', () => mocks);

import { metaCloudAdapter } from './adapters/meta-cloud';
import type { MessagingConnectionContext } from './types';

const ctx: MessagingConnectionContext = {
  accountId: 'acc_1',
  whatsappConfigId: 'cfg_1',
  providerKey: 'meta_cloud',
  connectionMethod: 'manual',
  phoneNumberId: 'pn_1',
  wabaId: 'waba_1',
  accessToken: 'EAA_tok',
  displayPhoneNumber: '+91 90000 00001',
  displayName: 'BusinzCalls',
};

describe('Phase I2 MetaCloudAdapter', () => {
  it('routes sendText, sendMedia, sendTemplate, and sendInteractive through meta-api', async () => {
    const t = await metaCloudAdapter.sendText(ctx, { to: '+919999999999', text: 'Hi' });
    expect(t.externalMessageId).toBe('wamid.text.1');
    expect(mocks.sendTextMessage).toHaveBeenCalledTimes(1);

    const m = await metaCloudAdapter.sendMedia!(ctx, {
      to: '+919999999999',
      kind: 'document',
      mediaUrl: 'https://example.com/quote.pdf',
      filename: 'quote.pdf',
    });
    expect(m.externalMessageId).toBe('wamid.media.1');

    const tpl = await metaCloudAdapter.sendTemplate!(ctx, {
      to: '+919999999999',
      templateName: 'welcome',
      language: 'en_US',
      params: ['Ravi'],
    });
    expect(tpl.externalMessageId).toBe('wamid.tpl.1');

    const btn = await metaCloudAdapter.sendInteractive!(ctx, {
      to: '+919999999999',
      payload: {
        kind: 'buttons',
        body: 'Choose',
        buttons: [{ id: '1', title: 'Yes' }],
      },
    });
    expect(btn.externalMessageId).toBe('wamid.btn.1');
  });

  it('normalizes Meta webhook message & status payloads into NormalizedInboundEvent[]', async () => {
    const raw = JSON.stringify({
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'pn_1' },
                contacts: [{ wa_id: '919999999999', profile: { name: 'Ravi' } }],
                messages: [
                  {
                    id: 'wamid.in.1',
                    from: '919999999999',
                    timestamp: '1700000000',
                    type: 'text',
                    text: { body: 'Need pricing' },
                  },
                ],
                statuses: [
                  {
                    id: 'wamid.out.1',
                    status: 'read',
                    timestamp: '1700000010',
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    const events = await metaCloudAdapter.parseWebhookEvents!(raw);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: 'message',
      providerKey: 'meta_cloud',
      externalConnectionId: 'pn_1',
      externalMessageId: 'wamid.in.1',
      fromPhone: '919999999999',
      contactName: 'Ravi',
      contentType: 'text',
      textBody: 'Need pricing',
    });
    expect(events[1]).toMatchObject({
      kind: 'status',
      providerKey: 'meta_cloud',
      externalMessageId: 'wamid.out.1',
      status: 'read',
    });
  });

  it('reports healthy status via verifyPhoneNumber', async () => {
    const h = await metaCloudAdapter.healthCheck(ctx);
    expect(h.healthy).toBe(true);
    expect(h.connectionState).toBe('connected');
  });
});
