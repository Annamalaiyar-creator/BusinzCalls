import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/v1/respond';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

const { findActiveKeyByHash } = await import('./store');

const activeRow = {
  id: 'key-1',
  account_id: 'acct-1',
  created_by: null,
  name: 'Key',
  scopes: [],
  expires_at: null,
  revoked_at: null,
};

beforeEach(() => {
  h.query.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('findActiveKeyByHash', () => {
  it('returns the row for an active key', async () => {
    h.query.mockResolvedValueOnce({ rows: [activeRow], rowCount: 1 });
    await expect(findActiveKeyByHash('h')).resolves.toEqual(activeRow);
  });

  it('returns null when no key matches', async () => {
    h.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    await expect(findActiveKeyByHash('h')).resolves.toBeNull();
  });

  it('returns null for a revoked key', async () => {
    h.query.mockResolvedValueOnce({
      rows: [{ ...activeRow, revoked_at: '2026-01-01T00:00:00Z' }],
      rowCount: 1,
    });
    await expect(findActiveKeyByHash('h')).resolves.toBeNull();
  });

  it('throws a 503 ApiError when the lookup fails', async () => {
    h.query.mockRejectedValueOnce(new Error('connection refused'));
    const err = await findActiveKeyByHash('h').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(503);
    expect((err as ApiError).code).toBe('unavailable');
  });
});
