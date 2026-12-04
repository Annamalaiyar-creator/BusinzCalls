import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import { claimFirstInboundMessage } from './first-inbound';

beforeEach(() => {
  h.query.mockReset();
});

describe('claimFirstInboundMessage', () => {
  it('only the first of two concurrent deliveries wins the claim', async () => {
    let claimed = false;
    h.query.mockImplementation(async () => {
      if (claimed) return { rows: [] };
      claimed = true;
      return { rows: [{ id: 'conv-1' }] };
    });

    const conversation = { id: 'conv-1', first_inbound_at: null };
    const [a, b] = await Promise.all([
      claimFirstInboundMessage(conversation, '2026-10-16T10:00:00.000Z'),
      claimFirstInboundMessage(conversation, '2026-10-16T10:00:01.000Z'),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(h.query.mock.calls[0][0]).toContain('first_inbound_at IS NULL');
  });

  it('skips the write when the snapshot already has a first inbound', async () => {
    const claimed = await claimFirstInboundMessage(
      { id: 'conv-1', first_inbound_at: '2026-01-01T00:00:00.000Z' },
      '2026-10-16T10:00:00.000Z'
    );
    expect(claimed).toBe(false);
    expect(h.query).not.toHaveBeenCalled();
  });

  it('fails closed on a database error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.query.mockRejectedValueOnce(new Error('boom'));
    const claimed = await claimFirstInboundMessage(
      { id: 'conv-1' },
      '2026-10-16T10:00:00.000Z'
    );
    expect(claimed).toBe(false);
    error.mockRestore();
  });
});
