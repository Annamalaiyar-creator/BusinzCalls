import { describe, expect, it } from 'vitest';
import {
  isMetaTestPhoneNumberId,
  sanitizeWebhookSummary,
} from './webhook-logs';

describe('webhook-logs', () => {
  it('detects Meta Dashboard test placeholder phone_number_ids', () => {
    expect(isMetaTestPhoneNumberId('123456123')).toBe(true);
    expect(isMetaTestPhoneNumberId('123456789')).toBe(true);
    expect(isMetaTestPhoneNumberId('test_123')).toBe(true);
    expect(isMetaTestPhoneNumberId('1487438917778556')).toBe(false);
    expect(isMetaTestPhoneNumberId(null)).toBe(false);
  });

  it('sanitizes message payloads without leaking PII or bodies', () => {
    const summary = sanitizeWebhookSummary('messages', {
      messaging_product: 'whatsapp',
      metadata: {
        display_phone_number: '15550199',
        phone_number_id: '1487438917778556',
      },
      contacts: [{ profile: { name: 'Secret Name' }, wa_id: '15551234567' }],
      messages: [
        { id: 'wamid.1', from: '15551234567', type: 'text', text: { body: 'secret body' } },
      ],
    });

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('secret body');
    expect(serialized).not.toContain('Secret Name');
    expect(serialized).not.toContain('15551234567');
    expect(summary).toMatchObject({
      field: 'messages',
      phone_number_id: '1487438917778556',
      message_count: 1,
      message_types: ['text'],
    });
  });

  it('sanitizes calls v27.0 payloads safely without leaking SDP', () => {
    const summary = sanitizeWebhookSummary('calls', {
      messaging_product: 'whatsapp',
      metadata: { phone_number_id: '1487438917778556' },
      calls: [
        {
          id: 'wacid.1',
          event: 'connect',
          session: { sdp_type: 'offer', sdp: 'v=0\r\no=- 12345' },
        },
      ],
    });

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('v=0');
    expect(summary).toMatchObject({
      field: 'calls',
      phone_number_id: '1487438917778556',
      call_count: 1,
      call_events: ['connect'],
    });
  });
});
