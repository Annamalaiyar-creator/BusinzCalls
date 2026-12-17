import { describe, it, expect, vi, beforeEach } from 'vitest';

// ------------------------------------------------------------
// Regression coverage for GHSA-xvrq-88hg-44q6.
//
// The per-automation handlers mutate through the service-role client,
// so tenancy is theirs to enforce. They used to match the row on
// `automations.user_id` (the immutable author), which a user removed
// from the account still satisfies — `remove_account_member` reseats
// them as `owner` of a fresh personal account, so `requireRole('agent')`
// passes and the account is never compared.
//
// The scenario below is exactly that: caller is an owner of `acc-new`,
// the automation lives in `acc-old`, and `user_id` still matches them.
// Every handler must answer 404 and touch nothing.
// ------------------------------------------------------------

const h = vi.hoisted(() => ({
  query: vi.fn(),
  withTenantTransaction: vi.fn(),
  state: {
    row: {
      id: 'auto-1',
      account_id: 'acc-old',
      user_id: 'user-removed',
      name: 'Old account automation',
      description: null as string | null,
      is_active: false,
      trigger_type: 'keyword_match',
      trigger_config: { keywords: ['hi'] },
    } as Record<string, unknown>,
    callerAccountId: 'acc-new',
    callerUserId: 'user-removed',
    writes: [] as { table: string; op: string; filters: [string, unknown][] }[],
  },
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
  withTenantTransaction: h.withTenantTransaction,
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

// The handlers no longer reach for the cookie-scoped SSR client, but
// keep it mocked: without this the pre-patch code under test would fail
// on `next/headers` instead of on the tenancy assertion, which would
// make this file useless as a regression test.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({
        data: { user: { id: h.state.callerUserId } },
        error: null,
      }),
    },
  }),
}));

vi.mock('@/lib/auth/account', () => {
  const getCurrentAccount = async () => ({
    accountId: h.state.callerAccountId,
    userId: h.state.callerUserId,
    role: 'owner',
  });
  const requireRole = async () => ({
    accountId: h.state.callerAccountId,
    userId: h.state.callerUserId,
    role: 'owner',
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
    toErrorResponse: (err: unknown) => ({
      body: { error: err instanceof Error ? err.message : 'error' },
      status: 403,
    }),
  };
});

vi.mock('@/lib/automations/steps-tree', () => ({
  loadStepsTree: async () => [],
  replaceSteps: async () => null,
  insertSteps: async () => null,
}));

import { GET, PATCH, DELETE } from './route';
import { POST as DUPLICATE } from './duplicate/route';

const params = Promise.resolve({ id: 'auto-1' });

beforeEach(() => {
  h.state.writes = [];
  h.state.callerAccountId = 'acc-new';
  h.query.mockReset();
  const execSql = async (sql: string, qParams: unknown[] = []) => {
    if (sql.includes('DELETE FROM public.automations')) {
      const [id, acct] = qParams as [string, string];
      const match =
        h.state.row.id === id && (!acct || h.state.row.account_id === acct);
      if (match) {
        h.state.writes.push({
          table: 'automations',
          op: 'delete',
          filters: [
            ['id', id],
            ['account_id', acct],
          ],
        });
      }
      return { rows: match ? [{ id }] : [] };
    }
    if (sql.includes('FROM public.automations')) {
      const [id, acct] = qParams as [string, string];
      const match =
        h.state.row.id === id && (!acct || h.state.row.account_id === acct);
      return { rows: match ? [h.state.row] : [] };
    }
    if (sql.includes('UPDATE public.automations')) {
      const id = qParams[qParams.length - 2] as string;
      const acct = qParams[qParams.length - 1] as string;
      const match =
        h.state.row.id === id && (!acct || h.state.row.account_id === acct);
      if (match) {
        h.state.writes.push({
          table: 'automations',
          op: 'update',
          filters: [
            ['id', id],
            ['account_id', acct],
          ],
        });
      }
      return { rows: match ? [h.state.row] : [] };
    }
    if (sql.includes('INSERT INTO public.automations')) {
      const inserted = {
        id: 'auto-copy',
        account_id: qParams[0],
        user_id: qParams[1],
        name: qParams[2],
      };
      h.state.writes.push({
        table: 'automations',
        op: 'insert',
        filters: Object.entries(inserted),
      });
      return { rows: [inserted] };
    }
    return { rows: [] };
  };
  h.query.mockImplementation(execSql);
  h.withTenantTransaction.mockImplementation(
    async (_ctx: unknown, fn: (c: { query: typeof execSql }) => Promise<unknown>) =>
      fn({ query: execSql })
  );
});

describe('automations/[id] tenancy (GHSA-xvrq-88hg-44q6)', () => {
  it('refuses a removed member who still matches user_id', async () => {
    const get = (await GET(new Request('http://t/'), {
      params,
    })) as unknown as {
      status: number;
    };
    expect(get.status).toBe(404);

    const patch = (await PATCH(
      new Request('http://t/', {
        method: 'PATCH',
        body: JSON.stringify({ name: 'pwned' }),
      }),
      { params }
    )) as unknown as { status: number };
    expect(patch.status).toBe(404);

    const del = (await DELETE(new Request('http://t/'), {
      params,
    })) as unknown as { status: number };
    expect(del.status).toBe(404);

    const dup = (await DUPLICATE(new Request('http://t/', { method: 'POST' }), {
      params,
    })) as unknown as { status: number };
    expect(dup.status).toBe(404);

    // Nothing was written into the account the caller left.
    expect(h.state.writes).toEqual([]);
  });

  it('still serves a member of the automation own account', async () => {
    h.state.callerAccountId = 'acc-old';

    const get = (await GET(new Request('http://t/'), {
      params,
    })) as unknown as {
      status: number;
      body: { automation: { id: string } };
    };
    expect(get.status).toBe(200);
    expect(get.body.automation.id).toBe('auto-1');

    const patch = (await PATCH(
      new Request('http://t/', {
        method: 'PATCH',
        body: JSON.stringify({ name: 'renamed' }),
      }),
      { params }
    )) as unknown as { status: number };
    expect(patch.status).toBe(200);

    const dup = (await DUPLICATE(new Request('http://t/', { method: 'POST' }), {
      params,
    })) as unknown as { status: number };
    expect(dup.status).toBe(201);
  });

  it('deletes exactly the caller account row', async () => {
    h.state.callerAccountId = 'acc-old';

    const del = (await DELETE(new Request('http://t/'), {
      params,
    })) as unknown as { status: number; body: unknown };
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ ok: true });
    expect(h.state.writes).toEqual([
      {
        table: 'automations',
        op: 'delete',
        filters: [
          ['id', 'auto-1'],
          ['account_id', 'acc-old'],
        ],
      },
    ]);
  });

  it('clones into the caller account, never the row stored account', async () => {
    h.state.callerAccountId = 'acc-old';
    await DUPLICATE(new Request('http://t/', { method: 'POST' }), { params });
    const insert = h.state.writes.find(
      (w) => w.table === 'automations' && w.op === 'insert'
    );
    expect(insert).toBeDefined();
    expect(insert!.filters).toContainEqual(['account_id', 'acc-old']);
  });
});
