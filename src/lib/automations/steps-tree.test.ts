import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  existingIds: [] as string[],
  query: vi.fn(),
  withTenantTransaction: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
  withTenantTransaction: h.withTenantTransaction,
}));

import { flattenSteps, replaceSteps } from './steps-tree';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const FRESH = '44444444-4444-4444-8444-444444444444';

interface SqlWrite {
  sql: string;
  params: unknown[];
}

const sqlWrites: SqlWrite[] = [];

beforeEach(() => {
  h.existingIds = [];
  sqlWrites.length = 0;
  h.query.mockReset();
  h.withTenantTransaction.mockReset();
  h.query.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes('FROM public.automation_steps')) {
      return { rows: h.existingIds.map((id) => ({ id })) };
    }
    if (sql.includes('FROM public.automations')) {
      return { rows: [{ account_id: 'acct-1' }] };
    }
    sqlWrites.push({ sql, params });
    return { rows: [] };
  });
  h.withTenantTransaction.mockImplementation(
    async (_ctx: unknown, fn: (c: { query: typeof h.query }) => Promise<unknown>) =>
      fn({
        query: vi.fn(async (sql: string, params: unknown[]) => {
          sqlWrites.push({ sql, params });
          return { rows: [] };
        }),
      } as unknown as { query: typeof h.query })
  );
});

describe('replaceSteps', () => {
  it('keeps the ids of steps that survive a save', async () => {
    h.existingIds = [A, B, C];

    const err = await replaceSteps('auto1', [
      { id: A, step_type: 'send_message', step_config: { text: 'hi' } },
      {
        id: B,
        step_type: 'condition',
        step_config: {},
        branches: {
          yes: [{ id: FRESH, step_type: 'wait', step_config: {} }],
          no: [],
        },
      },
    ]);

    expect(err).toBeNull();
    const upserts = sqlWrites.filter((w) =>
      w.sql.includes('INSERT INTO public.automation_steps')
    );
    const deletes = sqlWrites.filter((w) =>
      w.sql.includes('DELETE FROM public.automation_steps')
    );
    expect(upserts.map((u) => u.params[0])).toEqual([A, B, FRESH]);
    expect(upserts[2].params[2]).toBe(B);
    expect(deletes).toHaveLength(1);
    expect(deletes[0].params).toEqual(['auto1', [C]]);
  });

  it('skips the delete when nothing was removed', async () => {
    h.existingIds = [A];

    await replaceSteps('auto1', [
      { id: A, step_type: 'send_message', step_config: {} },
    ]);

    const deletes = sqlWrites.filter((w) =>
      w.sql.includes('DELETE FROM public.automation_steps')
    );
    expect(deletes).toHaveLength(0);
  });

  it('deletes every step when the builder sends none', async () => {
    h.existingIds = [A, B];

    await replaceSteps('auto1', []);

    const upserts = sqlWrites.filter((w) =>
      w.sql.includes('INSERT INTO public.automation_steps')
    );
    const deletes = sqlWrites.filter((w) =>
      w.sql.includes('DELETE FROM public.automation_steps')
    );
    expect(upserts).toHaveLength(0);
    expect(deletes).toHaveLength(1);
    expect(deletes[0].params).toEqual(['auto1', [A, B]]);
  });
});

describe('flattenSteps', () => {
  it('replaces malformed and duplicate ids with fresh ones', () => {
    const rows = flattenSteps('auto1', [
      { id: A, step_type: 'send_message', step_config: {} },
      { id: A, step_type: 'send_message', step_config: {} },
      { id: 'not-a-uuid', step_type: 'send_message', step_config: {} },
    ]);

    expect(rows[0].id).toBe(A);
    expect(rows[1].id).not.toBe(A);
    expect(rows[2].id).not.toBe('not-a-uuid');
    expect(rows.map((r) => r.position)).toEqual([0, 1, 2]);
  });
});
