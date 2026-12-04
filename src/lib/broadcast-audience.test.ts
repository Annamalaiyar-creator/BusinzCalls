import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import {
  countAudience,
  resolveAudienceContacts,
  type AudienceConfig,
} from './broadcast-audience';
import type { Contact } from '@/types';

function makeContacts(n: number): Contact[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `c-${i}`,
    account_id: 'acc-1',
    user_id: 'user-1',
    phone: `+1555000${String(i).padStart(4, '0')}`,
    name: `Contact ${i}`,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  })) as Contact[];
}

const noCsv = async (): Promise<Contact[]> => [];

beforeEach(() => {
  h.query.mockReset();
});

describe('resolveAudienceContacts', () => {
  it('returns every contact for "all"', async () => {
    const all = makeContacts(5);
    h.query.mockResolvedValueOnce({ rows: all });
    const result = await resolveAudienceContacts('acc-1', { type: 'all' }, noCsv);
    expect(result).toHaveLength(5);
  });

  it('resolves a tag audience and applies excludeTagIds', async () => {
    const all = makeContacts(4);
    h.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM public.contact_tags')) {
        const tagIds = params[0] as string[];
        if (tagIds.includes('tag-optout')) {
          return { rows: [{ contact_id: 'c-1' }] };
        }
        return {
          rows: [
            { contact_id: 'c-0' },
            { contact_id: 'c-1' },
            { contact_id: 'c-2' },
          ],
        };
      }
      if (sql.includes('FROM public.contacts')) {
        return { rows: [all[0], all[2]] };
      }
      return { rows: [] };
    });

    const result = await resolveAudienceContacts(
      'acc-1',
      {
        type: 'tags',
        tagIds: ['tag-customers'],
        excludeTagIds: ['tag-optout'],
      },
      noCsv
    );

    expect(result.map((c) => c.id)).toEqual(['c-0', 'c-2']);
  });

  it('resolves a custom-field audience', async () => {
    const all = makeContacts(2);
    h.query
      .mockResolvedValueOnce({
        rows: [{ contact_id: 'c-0' }, { contact_id: 'c-1' }],
      })
      .mockResolvedValueOnce({ rows: all });

    const result = await resolveAudienceContacts(
      'acc-1',
      {
        type: 'custom_field',
        customField: { fieldId: 'field-city', operator: 'is', value: 'Kaunas' },
      },
      noCsv
    );

    expect(result).toHaveLength(2);
  });

  it('applies excludes to CSV-resolved contacts', async () => {
    const all = makeContacts(3);
    h.query.mockResolvedValueOnce({ rows: [{ contact_id: 'c-0' }] });

    const result = await resolveAudienceContacts(
      'acc-1',
      {
        type: 'csv',
        csvContacts: [{ phone: '+1' }],
        excludeTagIds: ['tag-optout'],
      },
      async () => all
    );

    expect(result.map((c) => c.id)).toEqual(['c-1', 'c-2']);
  });

  it('returns nothing for an empty tag selection', async () => {
    expect(
      await resolveAudienceContacts('acc-1', { type: 'tags', tagIds: [] }, noCsv)
    ).toEqual([]);
    expect(h.query).not.toHaveBeenCalled();
  });

  it('surfaces a query failure instead of resolving an empty audience', async () => {
    h.query.mockRejectedValueOnce(new Error('denied'));
    await expect(
      resolveAudienceContacts('acc-1', { type: 'tags', tagIds: ['t'] }, noCsv)
    ).rejects.toThrow('Failed to fetch contact tags: denied');
  });
});

describe('countAudience', () => {
  it('counts "all" contacts', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ cnt: '42' }] });
    expect(await countAudience('acc-1', { type: 'all' })).toBe(42);
  });

  it('subtracts excludes from "all"', async () => {
    h.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM public.contact_tags')) {
        return { rows: [{ contact_id: 'c-0' }] };
      }
      if (sql.includes('COUNT(*)::text AS cnt')) {
        return { rows: [{ cnt: '10' }] };
      }
      return { rows: [] };
    });
    expect(
      await countAudience('acc-1', { type: 'all', excludeTagIds: ['tag-optout'] })
    ).toBe(9);
  });

  it('counts a tag audience minus excludes', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [{ contact_id: 'c-0' }, { contact_id: 'c-1' }, { contact_id: 'c-2' }],
      })
      .mockResolvedValueOnce({ rows: [{ contact_id: 'c-1' }] });
    expect(
      await countAudience('acc-1', {
        type: 'tags',
        tagIds: ['tag-big'],
        excludeTagIds: ['tag-optout'],
      })
    ).toBe(2);
  });

  it('counts a custom-field audience', async () => {
    h.query.mockResolvedValueOnce({
      rows: [{ contact_id: 'c-0' }, { contact_id: 'c-1' }],
    });
    expect(
      await countAudience('acc-1', {
        type: 'custom_field',
        customField: { fieldId: 'f', operator: 'contains', value: 'gold' },
      })
    ).toBe(2);
  });

  it('counts CSV rows without a query', async () => {
    const audience: AudienceConfig = {
      type: 'csv',
      csvContacts: [{ phone: '+1' }, { phone: '+2' }],
    };
    expect(await countAudience('acc-1', audience)).toBe(2);
    expect(h.query).not.toHaveBeenCalled();
  });

  it('returns null for a partially configured audience', async () => {
    expect(await countAudience('acc-1', { type: 'tags', tagIds: [] })).toBeNull();
    expect(
      await countAudience('acc-1', {
        type: 'custom_field',
        customField: { fieldId: 'f', operator: 'is', value: '' },
      })
    ).toBeNull();
    expect(await countAudience('acc-1', { type: 'csv' })).toBeNull();
  });
});
