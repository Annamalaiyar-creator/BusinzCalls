import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import { reopenClosedConversation } from './reopen';

beforeEach(() => {
  h.query.mockReset();
});

describe('reopenClosedConversation', () => {
  it('flips a closed conversation back to open', async () => {
    h.query.mockResolvedValueOnce({ rows: [] });

    const reopened = await reopenClosedConversation({
      id: 'conv-1',
      status: 'closed',
    });

    expect(reopened).toBe(true);
    expect(h.query).toHaveBeenCalledTimes(1);
    const [sql, params] = h.query.mock.calls[0];
    expect(sql).toContain("status = 'open'");
    expect(sql).toContain("status = 'closed'");
    expect(params[0]).toBe('conv-1');
  });

  it.each(['open', 'pending'])(
    'issues no query for a %s conversation',
    async (status) => {
      const reopened = await reopenClosedConversation({
        id: 'conv-1',
        status,
      });

      expect(reopened).toBe(false);
      expect(h.query).not.toHaveBeenCalled();
    }
  );

  it('issues no query when status is missing', async () => {
    expect(await reopenClosedConversation({ id: 'conv-1' })).toBe(false);
    expect(h.query).not.toHaveBeenCalled();
  });

  it('swallows a failed update so inbound processing continues', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.query.mockRejectedValueOnce(new Error('db down'));

    const reopened = await reopenClosedConversation({
      id: 'conv-1',
      status: 'closed',
    });

    expect(reopened).toBe(false);
    errSpy.mockRestore();
  });
});
