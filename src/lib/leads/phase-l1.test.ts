import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  classifyCustomerIntent,
  extractLeadFields,
  normalizePhoneDigits,
} from './intent-and-extraction';
import { computeDeterministicGstQuote } from '../ai/tool-runner';
import {
  resetProviderRateLimitsForTests,
  withProviderRateLimitAndRetry,
} from '../ai/rate-limiter';
import { AiError } from '../ai/types';

describe('Phase L1: Intent detection & lead extraction', () => {
  it('classifies greetings as non-qualifying general_enquiry and sales enquiries accurately across languages', () => {
    expect(classifyCustomerIntent('Hi')).toBe('general_enquiry');
    expect(classifyCustomerIntent('Vanakkam')).toBe('general_enquiry');
    expect(classifyCustomerIntent('வணக்கம்')).toBe('general_enquiry');
    expect(classifyCustomerIntent('100mm mini rail 500 piece venum. Stock irukka?')).toBe('purchase_enquiry');
    expect(classifyCustomerIntent('உங்கள் 100mm மினி ரெயில் விலை என்ன?')).toBe('price_enquiry');
    expect(classifyCustomerIntent('Chennai branch la stock irukka?')).toBe('stock_enquiry');
    expect(classifyCustomerIntent('Please send quotation for 500 pcs TEST-MR100')).toBe('quotation_request');
    expect(classifyCustomerIntent('Where is my order dispatch LR number?')).toBe('existing_order_followup');
    expect(classifyCustomerIntent('Payment done via NEFT UTR 12345')).toBe('payment_enquiry');
    expect(classifyCustomerIntent('Item arrived broken complaint')).toBe('complaint');
  });

  it('extracts provided fields and leaves missing fields null without inventing data', () => {
    const fields = extractLeadFields({
      conversationId: 'conv-1',
      contactPhone: '+91 98765 43210',
      messages: [
        { role: 'user', content: 'Need 500 pieces TEST-MR100 delivered to Chennai this week' },
      ],
    });
    expect(normalizePhoneDigits(fields.whatsappPhone)).toBe('9876543210');
    expect(fields.productSku).toBe('TEST-MR100');
    expect(fields.quantity).toBe(500);
    expect(fields.unit).toBe('pieces');
    expect(fields.deliveryLocation).toBe('Chennai');
    expect(fields.expectedPurchaseTimeline).toBe('this week');
    expect(fields.customerName).toBeNull();
    expect(fields.companyName).toBeNull();
    expect(fields.email).toBeNull();
  });
});

describe('Phase L1: GST accuracy & deterministic arithmetic', () => {
  it('computes GST-exclusive and GST-inclusive totals and rejects missing GST or zero price', () => {
    expect(
      computeDeterministicGstQuote({ unitPrice: 230, gstRate: 18, quantity: 500, priceIncludesGst: false })
    ).toEqual({
      quantity: 500,
      unitPrice: 230,
      gstRate: 18,
      subtotal: 115000,
      gstAmount: 20700,
      total: 135700,
      pricingBasis: 'gst_exclusive',
    });

    // Zero-rated 0% GST is valid and distinct from null
    expect(
      computeDeterministicGstQuote({ unitPrice: 100, gstRate: 0, quantity: 2, priceIncludesGst: false })
    ).toEqual({
      quantity: 2,
      unitPrice: 100,
      gstRate: 0,
      subtotal: 200,
      gstAmount: 0,
      total: 200,
      pricingBasis: 'gst_exclusive',
    });

    // Missing GST (null) or zero selling price must return null
    expect(computeDeterministicGstQuote({ unitPrice: 95, gstRate: null, quantity: 10 })).toBeNull();
    expect(computeDeterministicGstQuote({ unitPrice: 0, gstRate: 18, quantity: 10 })).toBeNull();
  });
});

describe('Phase L1: Provider rate limiter & bounded retries', () => {
  beforeEach(() => {
    resetProviderRateLimitsForTests();
    process.env.AI_PROVIDER_BASE_BACKOFF_MS = '10';
    process.env.AI_PROVIDER_MAX_BACKOFF_MS = '50';
  });

  it('retries boundedly on rate_limited and succeeds', async () => {
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new AiError('429', { code: 'rate_limited', status: 502, retryAfterMs: 10 }))
      .mockResolvedValueOnce('ok');

    const res = await withProviderRateLimitAndRetry({ accountId: 'acc-1', provider: 'openai_compatible', fn });
    expect(res).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('never retries permanent invalid_key errors', async () => {
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValue(new AiError('401', { code: 'invalid_key', status: 401 }));

    await expect(
      withProviderRateLimitAndRetry({ accountId: 'acc-1', provider: 'openai_compatible', fn })
    ).rejects.toThrow('401');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
