import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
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

import { POST } from './route';

function setStatus(status: string) {
  return POST(
    new Request('http://localhost/api/flows/flow-1/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    }),
    { params: Promise.resolve({ id: 'flow-1' }) }
  );
}

beforeEach(() => {
  h.tables = {
    flows: [{ id: 'flow-1', account_id: 'acct-1', status: 'active' }],
    flow_runs: [
      { id: 'run-live', flow_id: 'flow-1', status: 'active' },
      {
        id: 'run-done',
        flow_id: 'flow-1',
        status: 'completed',
        end_reason: 'end_node',
      },
      { id: 'run-other', flow_id: 'flow-2', status: 'active' },
    ],
  };

  const execSql = async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM public.flows')) {
      const [id, acct] = params as [string, string];
      return {
        rows: h.tables.flows.filter(
          (f) => f.id === id && (!acct || f.account_id === acct)
        ),
      };
    }
    if (sql.includes('FROM public.flow_nodes')) {
      return { rows: [] };
    }
    if (sql.includes('UPDATE public.flows')) {
      const [status, id, acct] = params as [string, string, string];
      const hit = h.tables.flows.filter(
        (f) => f.id === id && f.account_id === acct
      );
      for (const f of hit) f.status = status;
      return { rows: hit };
    }
    if (sql.includes('UPDATE public.flow_runs')) {
      const [reason, flowId] = params as [string, string, string];
      const hit = h.tables.flow_runs.filter(
        (r) => r.flow_id === flowId && r.status === 'active'
      );
      for (const r of hit) {
        r.status = 'cancelled';
        r.end_reason = reason;
      }
      return { rows: hit };
    }
    return { rows: [] };
  };

  h.query.mockImplementation(execSql);
  h.withTenantTransaction.mockImplementation(
    async (_ctx: unknown, fn: (c: { query: typeof execSql }) => Promise<unknown>) =>
      fn({ query: execSql })
  );
});

function runById(id: string) {
  return h.tables.flow_runs.find((r) => r.id === id);
}

describe('POST /api/flows/[id]/activate', () => {
  it.each(['archived', 'draft'])(
    'ends the active runs when the flow is set to %s',
    async (status) => {
      const res = await setStatus(status);
      expect(res.status).toBe(200);
      expect(runById('run-live')).toMatchObject({
        status: 'cancelled',
        end_reason: `flow_${status}`,
      });
      expect(runById('run-done')).toMatchObject({
        status: 'completed',
        end_reason: 'end_node',
      });
      expect(runById('run-other')).toMatchObject({ status: 'active' });
    }
  );
});
