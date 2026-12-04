import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import { addContactTagIfAbsent, removeContactTag } from './tag-write';

const input = {
  accountId: 'account-1',
  contactId: '11111111-1111-4111-8111-111111111111',
  tagId: '22222222-2222-4222-8222-222222222222',
};

beforeEach(() => {
  h.query.mockReset();
});

describe('addContactTagIfAbsent', () => {
  it('returns true only when the join row was inserted', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [{ id: input.contactId }] })
      .mockResolvedValueOnce({ rows: [{ id: input.tagId }] })
      .mockResolvedValueOnce({ rows: [{ id: 'join-1' }], rowCount: 1 });
    await expect(addContactTagIfAbsent(input)).resolves.toBe(true);
  });

  it('returns false when ON CONFLICT DO NOTHING inserts no row', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [{ id: input.contactId }] })
      .mockResolvedValueOnce({ rows: [{ id: input.tagId }] })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });
    await expect(addContactTagIfAbsent(input)).resolves.toBe(false);
  });

  it('wraps unexpected database errors as ContactTagWriteError', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [{ id: input.contactId }] })
      .mockResolvedValueOnce({ rows: [{ id: input.tagId }] })
      .mockRejectedValueOnce(new Error('db failure'));
    await expect(addContactTagIfAbsent(input)).rejects.toThrow(
      'Failed to add contact tag: db failure'
    );
  });

  it('refuses contacts and tags outside the account', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: input.tagId }] });
    await expect(addContactTagIfAbsent(input)).rejects.toMatchObject({
      status: 404,
    });

    h.query
      .mockResolvedValueOnce({ rows: [{ id: input.contactId }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(addContactTagIfAbsent(input)).rejects.toMatchObject({
      status: 404,
    });
  });

  it('rejects a non-UUID contact or tag id with 400 before querying', async () => {
    await expect(
      addContactTagIfAbsent({ ...input, tagId: 'not-a-uuid' })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      addContactTagIfAbsent({ ...input, contactId: 'contact-1' })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      removeContactTag({ ...input, tagId: "x'),(or" })
    ).rejects.toMatchObject({ status: 400 });
    expect(h.query).not.toHaveBeenCalled();
  });

  it('surfaces non-duplicate insert failures', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [{ id: input.contactId }] })
      .mockResolvedValueOnce({ rows: [{ id: input.tagId }] })
      .mockRejectedValueOnce(
        Object.assign(new Error('permission denied'), { code: '42501' })
      );
    await expect(addContactTagIfAbsent(input)).rejects.toThrow(
      'Failed to add contact tag: permission denied'
    );
  });
});
