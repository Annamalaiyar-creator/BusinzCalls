import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: mocks.query,
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({
    accountId: 'account-1',
  })),
}));

import { GET } from './route';

beforeEach(() => {
  mocks.query.mockReset();
  mocks.query.mockResolvedValue({ rows: [] });
});

describe('GET /api/v1/contacts', () => {
  it('rejects a non-UUID tag filter with 400 bad_request without querying', async () => {
    const res = await GET(
      new Request('https://x.test/api/v1/contacts?tag=vip')
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('bad_request');
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('searches phones by digits so a +E.164 search can match stored numbers', async () => {
    const res = await GET(
      new Request(
        `https://x.test/api/v1/contacts?search=${encodeURIComponent('+14155551234')}`
      )
    );
    expect(res.status).toBe(200);
    expect(mocks.query).toHaveBeenCalledTimes(1);
    const [sql, params] = mocks.query.mock.calls[0];
    expect(sql).toContain('ILIKE');
    expect(params[1]).toContain('14155551234');
  });
});
