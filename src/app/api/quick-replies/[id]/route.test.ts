import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  updates: [] as Record<string, unknown>[],
  query: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => {
  const requireRole = vi.fn(async () => ({ accountId: 'acc-1', userId: 'user-1' }));
  return {
    requireRole,
    withRole: vi.fn(
      async (
        _role: string,
        fn: (ctx: { accountId: string; userId: string }) => Promise<unknown>
      ) => fn(await requireRole())
    ),
    toErrorResponse: vi.fn(() =>
      Response.json({ error: 'auth' }, { status: 403 })
    ),
  };
});

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import { DELETE, PATCH } from './route';

const ID = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';
const params = (id = ID) => ({ params: Promise.resolve({ id }) });

function patch(body: unknown) {
  return new Request(`http://localhost/api/quick-replies/${ID}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  h.row = { kind: 'text', content_text: 'Hi', interactive_payload: null };
  h.updates = [];
  h.query.mockReset();
  h.query.mockImplementation(async (sql: string, qParams: unknown[] = []) => {
    if (sql.includes('FROM public.quick_replies')) {
      return { rows: h.row ? [h.row] : [] };
    }
    if (sql.includes('UPDATE public.quick_replies')) {
      const setPart = sql.split('SET ')[1]?.split(' WHERE ')[0] ?? '';
      const obj: Record<string, unknown> = {};
      for (const expr of setPart.split(',').map((s) => s.trim())) {
        const [col, valExpr] = expr.split('=').map((s) => s.trim());
        const m = valExpr?.match(/^\$(\d+)/);
        if (m) obj[col] = qParams[Number(m[1]) - 1];
      }
      h.updates.push(obj);
      return { rows: h.row ? [{ ...h.row, ...obj }] : [] };
    }
    if (sql.includes('DELETE FROM public.quick_replies')) {
      return { rows: h.row ? [{ id: 'q' }] : [] };
    }
    return { rows: [] };
  });
});

describe('/api/quick-replies/[id]', () => {
  it('PATCH returns 404 for a quick reply outside the account or missing', async () => {
    h.row = null;
    const res = await PATCH(patch({ title: 'x' }), params());
    expect(res.status).toBe(404);
    expect(h.updates).toHaveLength(0);
  });

  it('PATCH returns 404 for a non-UUID id without querying', async () => {
    const res = await PATCH(patch({ title: 'x' }), params('nope'));
    expect(res.status).toBe(404);
  });

  it('PATCH rejects emptying a text snippet without a kind', async () => {
    const res = await PATCH(patch({ content_text: '' }), params());
    expect(res.status).toBe(400);
    expect(h.updates).toHaveLength(0);
  });

  it('PATCH writes a valid partial edit', async () => {
    const res = await PATCH(patch({ content_text: 'Hello' }), params());
    expect(res.status).toBe(200);
    expect(h.updates).toEqual([{ content_text: 'Hello' }]);
  });

  it('DELETE returns 404 when nothing was deleted', async () => {
    h.row = null;
    const res = await DELETE(new Request('http://localhost'), params());
    expect(res.status).toBe(404);
  });

  it('DELETE returns ok when the row was deleted', async () => {
    const res = await DELETE(new Request('http://localhost'), params());
    expect(res.status).toBe(200);
  });
});
