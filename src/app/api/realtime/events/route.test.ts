import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockCookies = vi.fn();
const mockQuery = vi.fn();
const mockGetActiveNativeSession = vi.fn();
const mockSubscribe = vi.fn();
const mockUnsubscribe = vi.fn();

vi.mock('next/headers', () => ({
  cookies: () => mockCookies(),
}));

vi.mock('@/lib/db', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
}));

vi.mock('@/lib/db/pool', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  withTenantTransaction: async (
    _ctx: unknown,
    fn: (c: { query: (...args: unknown[]) => unknown }) => unknown
  ) => fn({ query: (...args: unknown[]) => mockQuery(...args) }),
}));

vi.mock('@/lib/auth/session', () => ({
  SESSION_COOKIE_NAME: 'bc_session',
  getActiveNativeSession: (...args: unknown[]) => mockGetActiveNativeSession(...args),
}));

vi.mock('@/lib/realtime/broker', () => ({
  getRealtimeBroker: () => ({
    subscribe: (...args: unknown[]) => mockSubscribe(...args),
  }),
}));

import { GET } from './route';

async function readChunks(reader: ReadableStreamDefaultReader<Uint8Array>, count: number) {
  const dec = new TextDecoder();
  let out = '';
  for (let i = 0; i < count; i++) {
    const { value, done } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out;
}

describe('GET /api/realtime/events', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockCookies.mockResolvedValue({
      get: (name: string) => (name === 'bc_session' ? { value: 'tok-123' } : undefined),
    });
    mockSubscribe.mockReturnValue({ ok: true, unsubscribe: mockUnsubscribe });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns 401 when no active session exists', async () => {
    mockGetActiveNativeSession.mockResolvedValueOnce(null);
    const res = await GET(new Request('http://localhost/api/realtime/events'));
    expect(res.status).toBe(401);
  });

  it('replays missed durable events when since is within retained window', async () => {
    mockGetActiveNativeSession.mockResolvedValue({
      userId: 'u1',
      accountId: 'a1',
      role: 'owner',
    });
    mockQuery
      .mockResolvedValueOnce({ rows: [{ min_seq: '5' }] })
      .mockResolvedValueOnce({
        rows: [
          {
            payload: {
              seq: 11,
              table: 'messages',
              op: 'INSERT',
              accountId: 'a1',
              id: 'm1',
              record: { id: 'm1' },
              oldRecord: null,
              ts: '2026-12-04T00:00:00Z',
            },
          },
        ],
      });

    const controller = new AbortController();
    const res = await GET(
      new Request('http://localhost/api/realtime/events?since=10', {
        signal: controller.signal,
      })
    );
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    const text = await readChunks(reader, 2);
    expect(text).toContain('event: connected');
    expect(text).toContain('id: 11');
    expect(text).toContain('event: db_change');
    expect(text).toContain('"id":"m1"');

    controller.abort();
    await reader.cancel();
  });

  it('emits resync_required when since is older than retained min_seq', async () => {
    mockGetActiveNativeSession.mockResolvedValue({
      userId: 'u1',
      accountId: 'a1',
      role: 'owner',
    });
    mockQuery.mockResolvedValueOnce({ rows: [{ min_seq: '50' }] });

    const controller = new AbortController();
    const res = await GET(
      new Request('http://localhost/api/realtime/events?since=10', {
        signal: controller.signal,
      })
    );
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    const text = await readChunks(reader, 2);
    expect(text).toContain('event: connected');
    expect(text).toContain('event: resync_required');

    controller.abort();
    await reader.cancel();
  });

  it('emits auth_revoked and closes stream when session is revoked before heartbeat', async () => {
    mockGetActiveNativeSession
      .mockResolvedValueOnce({
        userId: 'u1',
        accountId: 'a1',
        role: 'owner',
      })
      .mockResolvedValueOnce(null);

    const res = await GET(new Request('http://localhost/api/realtime/events'));
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    const initial = await readChunks(reader, 1);
    expect(initial).toContain('event: connected');

    await vi.advanceTimersByTimeAsync(15_000);
    const next = await readChunks(reader, 1);
    expect(next).toContain('event: auth_revoked');

    const end = await reader.read();
    expect(end.done).toBe(true);
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });
});
