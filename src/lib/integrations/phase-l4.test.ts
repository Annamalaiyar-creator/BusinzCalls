import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { verifyHmacSignature } from './inbound-webhooks';
import { renderValidatedTemplate } from './automation-rules';

describe('Phase L4: Authenticated Webhook Headers & Deterministic Templates', () => {
  it('authenticates timestamp and eventId in HMAC signature and rejects header tampering', () => {
    const rawBody = JSON.stringify({ event_id: 'evt_100', event: 'quotation.approved' });
    const secret = 'whsec_l4_test_secret';
    const ts = '1796600000';
    const evtId = 'evt_100';
    const sig = crypto
      .createHmac('sha256', secret)
      .update(`${ts}.${evtId}.${rawBody}`, 'utf8')
      .digest('hex');

    expect(verifyHmacSignature(rawBody, secret, `sha256=${sig}`, ts, evtId)).toBe(true);
    // Tampered timestamp or eventId must fail
    expect(verifyHmacSignature(rawBody, secret, `sha256=${sig}`, '1796600001', evtId)).toBe(false);
    expect(verifyHmacSignature(rawBody, secret, `sha256=${sig}`, ts, 'evt_999')).toBe(false);
  });

  it('renders permitted placeholders and strips unresolved/unpermitted placeholders cleanly', () => {
    const res = renderValidatedTemplate(
      'Hello {{customerName}}, quotation {{quotationReference}} for {{companyName}} is ready. {{secretField}}',
      {
        customerName: 'Karthik',
        reference: 'QTN-2026-01',
        companyName: 'Helios Energy',
        secretField: 'INTERNAL_MARGIN',
      }
    );
    expect(res.rendered).toBe('Hello Karthik, quotation QTN-2026-01 for Helios Energy is ready.');
    expect(res.unresolved).toEqual(['secretField']);
  });
});
