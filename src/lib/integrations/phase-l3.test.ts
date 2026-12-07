import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { verifyHmacSignature } from './inbound-webhooks';
import { deriveOrgQuotaKey } from '../ai/request-manager';

describe('Phase L3: Webhook HMAC & Explicit Quota Group', () => {
  it('verifies timing-safe HMAC-SHA256 signatures and rejects tampering', () => {
    const body = JSON.stringify({ event_id: 'evt_1', event: 'quotation.approved' });
    const secret = 'whsec_test_secret_12345';
    const sig = crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex');

    expect(verifyHmacSignature(body, secret, `sha256=${sig}`)).toBe(true);
    expect(verifyHmacSignature(body, secret, 'sha256=' + '0'.repeat(64))).toBe(false);
    expect(verifyHmacSignature(body + ' ', secret, `sha256=${sig}`)).toBe(false);
  });

  it('shares explicit admin-configured quotaGroup across different API keys', () => {
    const k1 = deriveOrgQuotaKey('openai_compatible', 'https://api.groq.com/openai/v1', 'gsk_key_alpha', 'groq-prod-org');
    const k2 = deriveOrgQuotaKey('openai_compatible', 'https://api.groq.com/openai/v1', 'gsk_key_beta', 'groq-prod-org');
    expect(k1).toBe('openai_compatible:group:groq-prod-org');
    expect(k1).toBe(k2);
  });
});
