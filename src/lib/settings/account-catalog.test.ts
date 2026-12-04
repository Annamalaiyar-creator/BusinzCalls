import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import { fetchAccountTags, fetchAccountTemplates } from './account-catalog';

beforeEach(() => {
  h.query.mockReset();
});

describe('fetchAccountTemplates', () => {
  it('returns every template in the account, including ones a teammate created', async () => {
    h.query.mockResolvedValueOnce({
      rows: [
        { id: 't1', account_id: 'acct-1', user_id: 'me' },
        { id: 't2', account_id: 'acct-1', user_id: 'teammate' },
      ],
    });

    const result = await fetchAccountTemplates('acct-1');

    expect(result).toHaveLength(2);
    expect(h.query.mock.calls[0][0]).toContain('FROM public.message_templates');
    expect(h.query.mock.calls[0][1]).toEqual(['acct-1']);
  });
});

describe('fetchAccountTags', () => {
  it('scopes tags by account rather than by the caller', async () => {
    h.query.mockResolvedValueOnce({
      rows: [
        { id: 'tag1', account_id: 'acct-1', user_id: 'me' },
        { id: 'tag2', account_id: 'acct-1', user_id: 'teammate' },
      ],
    });

    const result = await fetchAccountTags('acct-1');

    expect(result).toHaveLength(2);
    expect(h.query.mock.calls[0][0]).toContain('FROM public.tags');
    expect(h.query.mock.calls[0][0]).not.toContain('user_id');
    expect(h.query.mock.calls[0][1]).toEqual(['acct-1']);
  });
});
