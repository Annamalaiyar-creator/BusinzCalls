import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  txCalls: 0,
  query: vi.fn(),
  withTenantTransaction: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: vi.fn(async () => ({ accountId: 'acct-1', userId: 'u-1', role: 'admin' })),
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
  withTenantTransaction: h.withTenantTransaction,
}));

import { PUT } from './route';

const VALID_NODES = [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'bye' } },
  { node_key: 'bye', node_type: 'end', config: {} },
];

const DANGLING_NODES = [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'gone' } },
];

function seed(status: string) {
  h.tables = {
    flows: [
      {
        id: 'flow-1',
        account_id: 'acct-1',
        name: 'Welcome',
        status,
        trigger_type: 'keyword',
        trigger_config: { keywords: ['hi'] },
        entry_node_id: 'start',
      },
    ],
    flow_nodes: VALID_NODES.map((n) => ({ ...n, flow_id: 'flow-1' })),
  };
}

function put(body: unknown) {
  return PUT(
    new Request('http://localhost/api/flows/flow-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 'flow-1' }) }
  );
}

beforeEach(() => {
  h.txCalls = 0;
  const execSql = async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM public.flows')) {
      const [id, acct] = params as [string, string];
      return {
        rows: h.tables.flows.filter((f) => f.id === id && f.account_id === acct),
      };
    }
    if (sql.includes('DELETE FROM public.flow_nodes')) {
      const [flowId] = params as [string];
      h.tables.flow_nodes = h.tables.flow_nodes.filter(
        (n) => n.flow_id !== flowId
      );
      return { rows: [] };
    }
    if (sql.includes('FROM public.flow_nodes')) {
      const [flowId] = params as [string];
      return {
        rows: h.tables.flow_nodes.filter((n) => n.flow_id === flowId),
      };
    }
    if (sql.includes('INSERT INTO public.flow_nodes')) {
      const [flow_id, node_key, node_type, configJson, posX, posY] = params as [
        string,
        string,
        string,
        string,
        number,
        number,
      ];
      h.tables.flow_nodes.push({
        flow_id,
        node_key,
        node_type,
        config: JSON.parse(configJson),
        position_x: posX,
        position_y: posY,
      });
      return { rows: [] };
    }
    if (sql.includes('UPDATE public.flows')) {
      const id = params[params.length - 2] as string;
      const acct = params[params.length - 1] as string;
      const flow = h.tables.flows.find(
        (f) => f.id === id && f.account_id === acct
      );
      if (flow) {
        const setPart = sql.split('SET ')[1]?.split(' WHERE ')[0] ?? '';
        for (const expr of setPart.split(',').map((s) => s.trim())) {
          const [col, valExpr] = expr.split('=').map((s) => s.trim());
          const m = valExpr?.match(/^\$(\d+)/);
          if (m) {
            const v = params[Number(m[1]) - 1];
            flow[col] =
              (col === 'trigger_config' || col === 'fallback_policy') &&
              typeof v === 'string'
                ? JSON.parse(v)
                : v;
          }
        }
      }
      return { rows: flow ? [flow] : [] };
    }
    return { rows: [] };
  };

  h.query.mockImplementation(execSql);
  h.withTenantTransaction.mockImplementation(
    async (_ctx: unknown, fn: (c: { query: typeof execSql }) => Promise<unknown>) => {
      h.txCalls++;
      return fn({ query: execSql });
    }
  );
});

describe('PUT /api/flows/[id]', () => {
  it('rejects an invalid graph on a live flow without touching nodes', async () => {
    seed('active');
    const res = await put({ entry_node_id: 'start', nodes: DANGLING_NODES });
    expect(res.status).toBe(422);
    const json = await res.json();
    expect(json.error).toMatch(/live/);
    expect(
      json.issues.some((i: { severity: string }) => i.severity === 'error')
    ).toBe(true);
    expect(h.txCalls).toBe(0);
  });

  it('validates a header-only save on a live flow against the stored nodes', async () => {
    seed('active');
    const res = await put({ entry_node_id: 'missing' });
    expect(res.status).toBe(422);
  });

  it('replaces nodes atomically inside a transaction when the graph is valid', async () => {
    seed('active');
    const res = await put({ nodes: VALID_NODES });
    expect(res.status).toBe(200);
    expect(h.txCalls).toBe(1);
    expect(h.tables.flow_nodes).toHaveLength(2);
  });

  it('swaps the entry node in the same transaction as the nodes it points at', async () => {
    seed('active');
    const nodes = [
      {
        node_key: 'hello',
        node_type: 'start',
        config: { next_node_key: 'bye' },
      },
      { node_key: 'bye', node_type: 'end', config: {} },
    ];
    const res = await put({ name: ' Renamed ', entry_node_id: 'hello', nodes });
    expect(res.status).toBe(200);
    expect(h.txCalls).toBe(1);
    expect(h.tables.flows[0]).toMatchObject({
      name: 'Renamed',
      entry_node_id: 'hello',
    });
  });

  it('updates header-only saves inside a transaction', async () => {
    seed('draft');
    const res = await put({ name: 'Renamed' });
    expect(res.status).toBe(200);
    expect(h.txCalls).toBe(1);
    expect(h.tables.flows[0]).toMatchObject({ name: 'Renamed' });
  });

  it('lets a draft save an incomplete graph', async () => {
    seed('draft');
    const res = await put({ nodes: DANGLING_NODES });
    expect(res.status).toBe(200);
    expect(h.txCalls).toBe(1);
  });

  it.each([99999999, 0, -1, '24'])(
    'rejects on_timeout_hours %s before saving',
    async (hours) => {
      seed('draft');
      const res = await put({ fallback_policy: { on_timeout_hours: hours } });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/on_timeout_hours/);
      expect(h.tables.flows[0]).not.toHaveProperty('fallback_policy');
    }
  );

  it('saves a bounded on_timeout_hours', async () => {
    seed('draft');
    const res = await put({ fallback_policy: { on_timeout_hours: 48 } });
    expect(res.status).toBe(200);
    expect(h.tables.flows[0]).toMatchObject({
      fallback_policy: { on_timeout_hours: 48 },
    });
  });
});
