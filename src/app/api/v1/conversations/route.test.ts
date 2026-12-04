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

describe('GET /api/v1/conversations', () => {
  it('rejects a non-UUID contact_id with 400 bad_request', async () => {
    const res = await GET(
      new Request('https://x.test/api/v1/conversations?contact_id=abc')
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('bad_request');
  });

  it('filters by a valid contact_id', async () => {
    const contactId = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';
    const res = await GET(
      new Request(`https://x.test/api/v1/conversations?contact_id=${contactId}`)
    );
    expect(res.status).toBe(200);
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(mocks.query.mock.calls[0][1]).toContain(contactId);
  });
});
