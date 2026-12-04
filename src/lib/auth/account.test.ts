import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getActiveNativeSession: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({
  getActiveNativeSession: h.getActiveNativeSession,
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

const { getCurrentAccount, UnauthorizedError, ForbiddenError } =
  await import('./account');

beforeEach(() => {
  h.getActiveNativeSession.mockReset();
  h.query.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('getCurrentAccount', () => {
  it('resolves context via profiles then accounts point queries', async () => {
    h.getActiveNativeSession.mockResolvedValueOnce({ userId: 'user-1' });
    h.query
      .mockResolvedValueOnce({
        rows: [{ account_id: 'acct-1', account_role: 'owner' }],
      })
      .mockResolvedValueOnce({
        rows: [{ id: 'acct-1', name: 'Acme' }],
      });

    const ctx = await getCurrentAccount();

    expect(ctx).toMatchObject({
      userId: 'user-1',
      accountId: 'acct-1',
      role: 'owner',
      account: { id: 'acct-1', name: 'Acme' },
    });
    expect(h.query).toHaveBeenCalledTimes(2);
    expect(h.query.mock.calls[0][0]).toContain('FROM public.profiles');
    expect(h.query.mock.calls[1][0]).toContain('FROM public.accounts');
  });

  it('throws UnauthorizedError when there is no session', async () => {
    h.getActiveNativeSession.mockResolvedValueOnce(null);
    await expect(getCurrentAccount()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("maps a profiles query error to 'Could not load account context'", async () => {
    h.getActiveNativeSession.mockResolvedValueOnce({ userId: 'user-1' });
    h.query.mockRejectedValueOnce(new Error('db error'));
    await expect(getCurrentAccount()).rejects.toThrow(
      'Could not load account context'
    );
  });

  it("maps an accounts query error to 'Could not load account context'", async () => {
    h.getActiveNativeSession.mockResolvedValueOnce({ userId: 'user-1' });
    h.query
      .mockResolvedValueOnce({
        rows: [{ account_id: 'acct-1', account_role: 'admin' }],
      })
      .mockRejectedValueOnce(new Error('db error'));
    const err = await getCurrentAccount().catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err.message).toBe('Could not load account context');
  });

  it('rejects a profile not linked to an account', async () => {
    h.getActiveNativeSession.mockResolvedValueOnce({ userId: 'user-1' });
    h.query.mockResolvedValueOnce({
      rows: [{ account_id: null, account_role: null }],
    });
    await expect(getCurrentAccount()).rejects.toThrow(
      'Profile is not linked to an account'
    );
  });

  it('rejects an account_id that resolves to no readable account', async () => {
    h.getActiveNativeSession.mockResolvedValueOnce({ userId: 'user-1' });
    h.query
      .mockResolvedValueOnce({
        rows: [{ account_id: 'acct-1', account_role: 'viewer' }],
      })
      .mockResolvedValueOnce({ rows: [] });
    await expect(getCurrentAccount()).rejects.toThrow(
      'Profile is not linked to an account'
    );
  });
});
