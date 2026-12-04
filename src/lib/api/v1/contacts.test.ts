import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
  withTenantTransaction: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
  withTenantTransaction: h.withTenantTransaction,
}));

// Mock the two collaborators `setContactTags` writes through so the
// tests can assert exactly which joins it adds and removes.
const resolveImportTagIds = vi.fn();
vi.mock('@/lib/contacts/resolve-import-tags', () => ({
  resolveImportTagIds: (...args: unknown[]) => resolveImportTagIds(...args),
}));
const addContactTagAndDispatch = vi.fn();
vi.mock('@/lib/contacts/tag-events', () => ({
  addContactTagAndDispatch: (...args: unknown[]) =>
    addContactTagAndDispatch(...args),
}));

import {
  serializeContact,
  findOrCreateContact,
  setContactTags,
  addContactTags,
  ContactError,
  contactSearchFilter,
} from './contacts';

describe('serializeContact', () => {
  it('flattens contact_tags(tags(*)) onto a tags array and nulls missing fields', () => {
    const row = {
      id: 'c1',
      phone: '+14155550123',
      name: 'Jane',
      email: null,
      company: 'Acme',
      avatar_url: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
      contact_tags: [
        { tags: { id: 't1', name: 'vip', color: '#fff' } },
        { tags: null }, // orphaned join — dropped
      ],
    };
    expect(serializeContact(row)).toEqual({
      id: 'c1',
      phone: '+14155550123',
      name: 'Jane',
      email: null,
      company: 'Acme',
      avatar_url: null,
      tags: [{ id: 't1', name: 'vip', color: '#fff' }],
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
    });
  });

  it('tolerates a row with no contact_tags key', () => {
    const row = {
      id: 'c2',
      phone: '+1',
      name: null,
      email: null,
      company: null,
      avatar_url: null,
      created_at: 'a',
      updated_at: 'b',
    };
    expect(serializeContact(row).tags).toEqual([]);
  });
});

describe('findOrCreateContact', () => {
  it('rejects a non-E.164 phone with a 400 ContactError', async () => {
    await expect(
      findOrCreateContact('acc', 'user', { phone: 'not-a-number' })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      findOrCreateContact('acc', 'user', { phone: 'not-a-number' })
    ).rejects.toBeInstanceOf(ContactError);
  });

  it('rejects a number without a leading + before any DB call (#586)', async () => {
    for (const phone of ['4155551212', '14155551212', '+1234567']) {
      await expect(
        findOrCreateContact('acc', 'user', { phone })
      ).rejects.toMatchObject({ status: 400 });
    }
  });
});

describe('setContactTags', () => {
  function fakeContactTagsDb(currentTagIds: string[]) {
    const removed: string[] = [];
    h.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('SELECT tag_id FROM public.contact_tags')) {
        return { rows: currentTagIds.map((tag_id) => ({ tag_id })) };
      }
      if (sql.includes('DELETE FROM public.contact_tags')) {
        removed.push(...((params[1] as string[]) ?? []));
        return { rows: [] };
      }
      return { rows: [] };
    });
    return { removed };
  }

  const allAccountTags = new Map([
    ['a', 'tag-a'],
    ['b', 'tag-b'],
    ['c', 'tag-c'],
  ]);

  beforeEach(() => {
    h.query.mockReset();
    resolveImportTagIds.mockReset();
    addContactTagAndDispatch.mockReset();
    resolveImportTagIds.mockResolvedValue({
      tagIdByKey: allAccountTags,
      skippedNames: [],
    });
    addContactTagAndDispatch.mockResolvedValue({
      added: true,
      dispatched: false,
    });
  });

  it('only attaches the requested tags and removes unrelated ones (#560)', async () => {
    const { removed } = fakeContactTagsDb(['tag-c']);

    await setContactTags('acc', 'user', 'c1', ['a']);

    const added = addContactTagAndDispatch.mock.calls.map(
      ([input]) => (input as { tagId: string }).tagId
    );
    expect(added).toEqual(['tag-a']);
    expect(removed).toEqual(['tag-c']);
  });

  it('normalizes requested names like resolveImportTagIds (trim, case, empty, dupes)', async () => {
    const { removed } = fakeContactTagsDb([]);

    await setContactTags('acc', 'user', 'c1', [' A ', 'a', 'B', '', '  ']);

    const added = addContactTagAndDispatch.mock.calls.map(
      ([input]) => (input as { tagId: string }).tagId
    );
    expect(added.sort()).toEqual(['tag-a', 'tag-b']);
    expect(removed).toEqual([]);
  });

  it('addContactTags attaches only missing requested tags and removes nothing', async () => {
    const { removed } = fakeContactTagsDb(['tag-a', 'tag-c']);

    await addContactTags('acc', 'user', 'c1', ['a', 'b']);

    const added = addContactTagAndDispatch.mock.calls.map(
      ([input]) => (input as { tagId: string }).tagId
    );
    expect(added).toEqual(['tag-b']);
    expect(removed).toEqual([]);
  });

  it('clears every tag when passed an empty list', async () => {
    const { removed } = fakeContactTagsDb(['tag-a', 'tag-c']);

    await setContactTags('acc', 'user', 'c1', []);

    expect(addContactTagAndDispatch).not.toHaveBeenCalled();
    expect(removed.sort()).toEqual(['tag-a', 'tag-c']);
  });
});

describe('contactSearchFilter', () => {
  it('searches the phone column by digits only so a +E.164 query matches', () => {
    expect(contactSearchFilter('+1 (415) 555-1234')).toBe(
      'name.ilike.*+1 415 555-1234*,phone.ilike.*14155551234*'
    );
  });

  it('skips the phone condition when the search has no digits', () => {
    expect(contactSearchFilter('Jane')).toBe('name.ilike.*Jane*');
  });

  it('returns null for a search that sanitizes to nothing', () => {
    expect(contactSearchFilter('  ,()*%  ')).toBeNull();
  });

  it('strips PostgREST delimiters and ilike wildcards from the term', () => {
    expect(contactSearchFilter('a,b)c(d*e%f')).toBe('name.ilike.*abcdef*');
  });

  it('escapes the single-character ilike wildcard', () => {
    expect(contactSearchFilter('jane_doe')).toBe('name.ilike.*jane\\_doe*');
  });
});
