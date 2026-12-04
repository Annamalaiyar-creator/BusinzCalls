import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import {
  removeBusinessReaction,
  setBusinessReaction,
} from './business-reaction';

beforeEach(() => {
  h.query.mockReset();
});

describe('setBusinessReaction / removeBusinessReaction', () => {
  it("clears other agents' rows before saving this agent's", async () => {
    h.query.mockResolvedValue({ rows: [] });
    const error = await setBusinessReaction(
      { messageId: 'm1', conversationId: 'c1' },
      'agent-b',
      '❤️'
    );
    expect(error).toBeNull();
    expect(h.query).toHaveBeenCalledTimes(2);
    expect(h.query.mock.calls[0][0]).toContain(
      'DELETE FROM public.message_reactions'
    );
    expect(h.query.mock.calls[0][1]).toEqual(['m1', 'agent-b']);
    expect(h.query.mock.calls[1][0]).toContain(
      'INSERT INTO public.message_reactions'
    );
  });

  it('upserts the reaction atomically with ON CONFLICT DO UPDATE', async () => {
    h.query.mockResolvedValue({ rows: [] });

    const error = await setBusinessReaction(
      { messageId: 'm1', conversationId: 'c1' },
      'agent-b',
      '❤️'
    );
    expect(error).toBeNull();
    expect(h.query.mock.calls[1][0]).toContain('ON CONFLICT');
  });

  it('removes all agent reactions on empty reaction', async () => {
    h.query.mockResolvedValueOnce({ rows: [] });
    const error = await removeBusinessReaction('m1');
    expect(error).toBeNull();
    expect(h.query).toHaveBeenCalledTimes(1);
    expect(h.query.mock.calls[0][0]).toContain(
      'DELETE FROM public.message_reactions'
    );
    expect(h.query.mock.calls[0][1]).toEqual(['m1']);
  });
});
