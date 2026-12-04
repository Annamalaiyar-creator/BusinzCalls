import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import {
  DEFAULT_APPROVED_TEST_NUMBERS,
  checkOutboundAutomationSafety,
  isApprovedTestNumber,
  normalizeTestNumbersList,
  normalizeToE164,
} from './reply-eligibility';

describe('reply-eligibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes spaced Indian number +91 70929 96057 to E.164', () => {
    expect(normalizeToE164('+91 70929 96057')).toBe('+917092996057');
    expect(normalizeToE164('0091-70929-96057')).toBe('+917092996057');
    expect(normalizeToE164('abc')).toBeNull();
    expect(DEFAULT_APPROVED_TEST_NUMBERS).toContain('+917092996057');
  });

  it('validates and deduplicates test number lists', () => {
    const res = normalizeTestNumbersList([
      '+91 70929 96057',
      '+917092996057',
      'bad-number',
    ]);
    expect(res.numbers).toEqual(['+917092996057']);
    expect(res.invalid).toEqual(['bad-number']);
  });

  it('matches approved test numbers regardless of formatting', () => {
    expect(isApprovedTestNumber('+91 70929 96057', ['+917092996057'])).toBe(true);
    expect(isApprovedTestNumber('+919999900000', ['+917092996057'])).toBe(false);
  });

  it('blocks outbound automations in test mode for non-approved numbers', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [{ dry_run_mode: false, messaging_automation_enabled: true }],
      })
      .mockResolvedValueOnce({
        rows: [{ reply_mode: 'test', approved_test_numbers: ['+917092996057'] }],
      });

    const blocked = await checkOutboundAutomationSafety({
      accountId: 'acc-1',
      contactPhone: '+919876543210',
    });
    expect(blocked).toEqual({
      allowed: false,
      reason: 'test_mode_number_not_approved',
    });

    h.query
      .mockResolvedValueOnce({
        rows: [{ dry_run_mode: false, messaging_automation_enabled: true }],
      })
      .mockResolvedValueOnce({
        rows: [{ reply_mode: 'test', approved_test_numbers: ['+917092996057'] }],
      });

    const allowed = await checkOutboundAutomationSafety({
      accountId: 'acc-1',
      contactPhone: '+91 70929 96057',
    });
    expect(allowed).toEqual({ allowed: true });
  });
});
