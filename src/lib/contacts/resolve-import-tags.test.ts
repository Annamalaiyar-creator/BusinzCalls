import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import {
  assignImportedContactTags,
  resolveImportTagIds,
} from './resolve-import-tags';

beforeEach(() => {
  h.query.mockReset();
});

const params = {
  accountId: 'acc',
  userId: 'user',
  canCreateTags: true,
};

describe('resolveImportTagIds', () => {
  it('looks up only the requested names case-insensitively without creating duplicates', async () => {
    h.query.mockResolvedValueOnce({
      rows: [{ id: 't-vip', name: 'VIP' }],
    });

    const result = await resolveImportTagIds({
      ...params,
      tagNames: [' vip ', 'VIP'],
    });

    expect(h.query).toHaveBeenCalledTimes(1);
    expect(h.query.mock.calls[0][1]).toEqual(['acc', ['vip']]);
    expect(result.tagIdByKey).toEqual(new Map([['vip', 't-vip']]));
  });

  it('reports missing names as skipped when the caller cannot create tags', async () => {
    h.query.mockResolvedValueOnce({ rows: [] });

    const result = await resolveImportTagIds({
      ...params,
      canCreateTags: false,
      tagNames: ['new'],
    });

    expect(result.skippedNames).toEqual(['new']);
    expect(h.query).toHaveBeenCalledTimes(1);
  });

  it('creates missing tags using ON CONFLICT DO NOTHING and refreshes ids', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [] }) // initial lookup
      .mockResolvedValueOnce({ rows: [] }) // INSERT ... ON CONFLICT DO NOTHING
      .mockResolvedValueOnce({ rows: [{ id: 't-new', name: 'fresh' }] }); // refresh

    const result = await resolveImportTagIds({
      ...params,
      tagNames: ['fresh'],
    });

    expect(result.tagIdByKey.get('fresh')).toBe('t-new');
    expect(h.query.mock.calls[1][0]).toContain('ON CONFLICT');
    expect(h.query.mock.calls[1][1]).toEqual([
      'user',
      'acc',
      'fresh',
      '#3b82f6',
    ]);
  });

  it('converges on the oldest tag when a concurrent insert won the race', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          { id: 't-winner', name: 'Lead' },
          { id: 't-second', name: 'lead' },
        ],
      });

    const result = await resolveImportTagIds({
      ...params,
      tagNames: ['lead'],
    });

    expect(result.tagIdByKey.get('lead')).toBe('t-winner');
  });
});

describe('assignImportedContactTags', () => {
  it('deduplicates tag assignments per contact and inserts via unnest', async () => {
    h.query.mockResolvedValueOnce({ rows: [] });
    const tagIdByKey = new Map([['vip', 'tag-vip']]);

    const count = await assignImportedContactTags(
      [{ contactId: 'c-1', tagNames: ['VIP', ' vip '] }],
      tagIdByKey
    );

    expect(count).toBe(1);
    expect(h.query).toHaveBeenCalledTimes(1);
    expect(h.query.mock.calls[0][1]).toEqual([['c-1'], ['tag-vip']]);
  });

  it('is a no-op when no tags resolve', async () => {
    const count = await assignImportedContactTags(
      [{ contactId: 'c-1', tagNames: ['missing'] }],
      new Map()
    );
    expect(count).toBe(0);
    expect(h.query).not.toHaveBeenCalled();
  });
});
