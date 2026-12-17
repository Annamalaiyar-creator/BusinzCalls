import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  since: null as string | null,
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock('@/lib/auth/account', () => {
  const getCurrentAccount = async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
  });
  const requireRole = async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
  });
  return {
    getCurrentAccount,
    requireRole,
    withAccountContext: async <T>(fn: (ctx: unknown) => Promise<T>) =>
      fn(await getCurrentAccount()),
    withRole: async <T>(_min: string, fn: (ctx: unknown) => Promise<T>) =>
      fn(await requireRole()),
    withPermission: async <T>(_perm: string, fn: (ctx: unknown) => Promise<T>) =>
      fn(await requireRole()),
    toErrorResponse: () => ({ body: { error: 'error' }, status: 500 }),
  };
});

import { GET } from './route';

type UsageBody = {
  truncated: boolean;
  time_zone: string;
  totals: { calls: number; total_tokens: number };
  daily: { date: string; tokens: number; calls: number }[];
};

function get(query: string) {
  return GET(
    new Request(`http://t/api/ai/usage?${query}`)
  ) as unknown as Promise<{
    status: number;
    body: UsageBody;
  }>;
}

function row(createdAt: string, tokens = 10) {
  return {
    created_at: createdAt,
    mode: 'draft',
    provider: 'openai',
    model: 'gpt-test',
    prompt_tokens: tokens,
    completion_tokens: 0,
    total_tokens: tokens,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-05-18T12:00:00Z'));
  h.rows = [];
  h.since = null;
  h.query.mockReset();
  h.query.mockImplementation(async (_sql: string, params: unknown[]) => {
    h.since = (params[1] as string) ?? null;
    return { rows: h.rows.slice(0, 10_001) };
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api/ai/usage', () => {
  it('buckets days in the caller time zone', async () => {
    h.rows = [row('2026-05-18T03:00:00Z')];
    const la = await get('days=2&tz=America/Los_Angeles');
    expect(la.body.time_zone).toBe('America/Los_Angeles');
    expect(h.since).toBe('2026-05-17T07:00:00.000Z');
    expect(la.body.daily).toEqual([
      { date: '2026-05-17', tokens: 10, calls: 1 },
      { date: '2026-05-18', tokens: 0, calls: 0 },
    ]);

    const utc = await get('days=2');
    expect(utc.body.time_zone).toBe('UTC');
    expect(utc.body.daily[1]).toEqual({
      date: '2026-05-18',
      tokens: 10,
      calls: 1,
    });
  });

  it('falls back to UTC for an invalid zone', async () => {
    const res = await get('days=2&tz=Mars/Olympus');
    expect(res.body.time_zone).toBe('UTC');
  });

  it('loads more than 1000 rows without PostgREST paging', async () => {
    h.rows = Array.from({ length: 2500 }, () => row('2026-05-18T10:00:00Z', 1));
    const res = await get('days=1');
    expect(res.body.totals.calls).toBe(2500);
    expect(res.body.truncated).toBe(false);
  });

  it('flags truncation once the row cap is exceeded', async () => {
    h.rows = Array.from({ length: 10_050 }, () =>
      row('2026-05-18T10:00:00Z', 1)
    );
    const res = await get('days=1');
    expect(res.body.truncated).toBe(true);
    expect(res.body.totals.calls).toBe(10_000);
  });
});
