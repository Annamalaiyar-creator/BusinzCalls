import { describe, expect, it, vi } from 'vitest';
import { deriveOrgQuotaKey, executeManagedAiRequest } from '../ai/request-manager';
import { AiError } from '../ai/types';
import { computeDeterministicGstQuote } from '../ai/tool-runner';

describe('Phase L2: AI Request Manager & Quotation Tax Math', () => {
  it('derives shared orgQuotaKey for identical provider/host/key-prefix', () => {
    const k1 = deriveOrgQuotaKey('openai_compatible', 'https://api.groq.com/openai/v1', 'gsk_org12345678_a');
    const k2 = deriveOrgQuotaKey('openai_compatible', 'https://api.groq.com/openai/v1', 'gsk_org12345678_b');
    expect(k1).toBe(k2);
  });

  it('retries rate_limited boundedly and never retries permanent errors', async () => {
    process.env.AI_PROVIDER_BASE_BACKOFF_MS = '10';
    process.env.AI_PROVIDER_MAX_BACKOFF_MS = '20';
    const fn = vi
      .fn<() => Promise<{ text: string; usage: null }>>()
      .mockRejectedValueOnce(new AiError('429', { code: 'rate_limited', status: 502, retryAfterMs: 5 }))
      .mockResolvedValueOnce({ text: 'ok', usage: null });

    const res = await executeManagedAiRequest({ provider: 'openai_compatible', fn });
    expect(res.text).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);

    const perm = vi
      .fn<() => Promise<{ text: string; usage: null }>>()
      .mockRejectedValue(new AiError('401', { code: 'invalid_key', status: 401 }));
    await expect(executeManagedAiRequest({ provider: 'openai_compatible', fn: perm })).rejects.toThrow('401');
    expect(perm).toHaveBeenCalledTimes(1);
  });

  it('computes multi-line deterministic GST-exclusive and GST-inclusive totals accurately', () => {
    const l1 = computeDeterministicGstQuote({ unitPrice: 230, gstRate: 18, quantity: 500, priceIncludesGst: false });
    const l2 = computeDeterministicGstQuote({ unitPrice: 310, gstRate: 18, quantity: 200, priceIncludesGst: false });
    expect(l1?.subtotal).toBe(115000);
    expect(l1?.gstAmount).toBe(20700);
    expect(l1?.total).toBe(135700);
    expect(l2?.subtotal).toBe(62000);
    expect(l2?.gstAmount).toBe(11160);
    expect(l2?.total).toBe(73160);

    const inc = computeDeterministicGstQuote({ unitPrice: 118, gstRate: 18, quantity: 10, priceIncludesGst: true });
    expect(inc).toEqual({
      quantity: 10,
      unitPrice: 118,
      gstRate: 18,
      subtotal: 1000,
      gstAmount: 180,
      total: 1180,
      pricingBasis: 'gst_inclusive',
    });
  });
});
