type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;

export type FakeTables = Record<string, Row[]>;

function readColumn(row: Row, column: string): unknown {
  const [base, jsonKey] = column.split('->>');
  if (jsonKey === undefined) return row[base];
  const json = row[base] as Row | null | undefined;
  return json?.[jsonKey] ?? null;
}

export function createFakeDb(
  tables: FakeTables,
  failingTables: ReadonlySet<string> = new Set()
) {
  let idCounter = 0;

  function from(table: string) {
    tables[table] ??= [];
    const filters: Filter[] = [];
    let op: 'select' | 'update' | 'insert' | 'delete' = 'select';
    let patch: Row = {};
    let inserted: Row[] = [];
    let limit: number | null = null;
    let headCount = false;

    const execute = () => {
      if (failingTables.has(table)) {
        return {
          data: null,
          error: { message: `${table} unavailable` },
          count: null,
        };
      }
      const rows = tables[table];
      if (op === 'insert') {
        return {
          data: inserted.map((r) => structuredClone(r)),
          error: null,
          count: null,
        };
      }
      const matched = rows.filter((r) => filters.every((f) => f(r)));
      if (op === 'update') {
        for (const r of matched) Object.assign(r, structuredClone(patch));
        return {
          data: matched.map((r) => structuredClone(r)),
          error: null,
          count: null,
        };
      }
      if (op === 'delete') {
        tables[table] = rows.filter((r) => !matched.includes(r));
        return { data: null, error: null, count: null };
      }
      const limited = limit === null ? matched : matched.slice(0, limit);
      return {
        data: headCount ? null : limited.map((r) => structuredClone(r)),
        error: null,
        count: matched.length,
      };
    };

    const builder: Record<string, unknown> = {
      select: (_cols?: string, opts?: { head?: boolean }) => {
        if (opts?.head) headCount = true;
        return builder;
      },
      eq: (column: string, value: unknown) => {
        filters.push((r) => readColumn(r, column) === value);
        return builder;
      },
      is: (column: string, value: unknown) => {
        filters.push((r) => (readColumn(r, column) ?? null) === value);
        return builder;
      },
      in: (column: string, values: unknown[]) => {
        filters.push((r) => values.includes(readColumn(r, column)));
        return builder;
      },
      filter: (column: string, operator: string, value: unknown) => {
        if (operator === 'eq')
          filters.push((r) => readColumn(r, column) === value);
        return builder;
      },
      order: () => builder,
      limit: (n: number) => {
        limit = n;
        return builder;
      },
      update: (values: Row) => {
        op = 'update';
        patch = values;
        return builder;
      },
      delete: () => {
        op = 'delete';
        return builder;
      },
      insert: (values: Row | Row[]) => {
        op = 'insert';
        const list = Array.isArray(values) ? values : [values];
        inserted = list.map((v) => {
          idCounter += 1;
          return {
            id: `gen-${idCounter}`,
            vars: {},
            reprompt_count: 0,
            transition_seq: 0,
            ...v,
          };
        });
        tables[table].push(...inserted);
        return builder;
      },
      maybeSingle: async () => {
        const result = execute();
        const data = Array.isArray(result.data)
          ? (result.data[0] ?? null)
          : null;
        return { data, error: result.error };
      },
      then: (resolve: (r: ReturnType<typeof execute>) => unknown) =>
        Promise.resolve().then(() => resolve(execute())),
    };
    return builder;
  }

  return {
    from,
    rpc: async () => ({ error: null }),
  };
}

export interface FakeSqlHooks {
  onInsert?: (table: string, row: Row) => void;
  onUpdate?: (table: string, patch: Row) => void;
  onFlowExecutionCount?: (flowId: string) => void;
}

export function createFakeSqlQuery(
  tables: FakeTables,
  failingTables: ReadonlySet<string> = new Set(),
  hooks: FakeSqlHooks = {}
) {
  let idCounter = 0;

  return async (sql: string, params: unknown[] = []) => {
    const t = (name: string) => {
      tables[name] ??= [];
      return tables[name];
    };

    if (sql.includes('FROM public.flow_runs')) {
      if (failingTables.has('flow_runs')) throw new Error('flow_runs unavailable');
      const [accountId, contactId] = params as [string, string];
      const rows = t('flow_runs').filter(
        (r) =>
          r.account_id === accountId &&
          r.contact_id === contactId &&
          r.status === 'active'
      );
      return { rows: rows.map((r) => structuredClone(r)) };
    }

    if (sql.includes('FROM public.flows')) {
      if (failingTables.has('flows')) throw new Error('flows unavailable');
      if (sql.includes('WHERE id = $1')) {
        const [flowId] = params as [string];
        const rows = t('flows').filter((r) => r.id === flowId);
        return { rows: rows.map((r) => structuredClone(r)) };
      }
      const [accountId] = params as [string];
      const rows = t('flows').filter(
        (r) => r.account_id === accountId && r.status === 'active'
      );
      return { rows: rows.map((r) => structuredClone(r)) };
    }

    if (sql.includes('FROM public.flow_nodes')) {
      if (failingTables.has('flow_nodes')) throw new Error('flow_nodes unavailable');
      const [flowId] = params as [string];
      const rows = t('flow_nodes').filter((r) => r.flow_id === flowId);
      return { rows: rows.map((r) => structuredClone(r)) };
    }

    if (sql.includes('FROM public.flow_run_events')) {
      const rows = t('flow_run_events');
      const [accountId] = params as [string];
      const activeIds = new Set(
        t('flow_runs')
          .filter((r) => r.account_id === accountId)
          .map((r) => r.id)
      );
      const cnt = rows.filter((e) => activeIds.has(e.flow_run_id)).length;
      return { rows: [{ cnt: String(cnt) }] };
    }

    if (sql.includes('INSERT INTO public.flow_run_events')) {
      const [flow_run_id, event_type, node_key, payloadJson] = params as [
        string,
        string,
        string | null,
        string,
      ];
      const isTimeout = sql.includes("'timeout'");
      const rawPayload = isTimeout ? node_key : payloadJson;
      const row = {
        id: `evt-${++idCounter}`,
        flow_run_id,
        event_type: isTimeout ? 'timeout' : event_type,
        node_key: isTimeout ? null : node_key,
        payload: typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload,
      };
      t('flow_run_events').push(row);
      hooks.onInsert?.('flow_run_events', row);
      return { rows: [structuredClone(row)] };
    }

    if (sql.includes('INSERT INTO public.flow_runs')) {
      if (failingTables.has('flow_runs')) throw new Error('flow_runs unavailable');
      const [flow_id, account_id, user_id, contact_id, conversation_id, current_node_key] =
        params as [string, string, string, string, string, string | null];
      const existingActive = t('flow_runs').find(
        (r) =>
          r.account_id === account_id &&
          r.contact_id === contact_id &&
          r.status === 'active'
      );
      if (existingActive) {
        const err = new Error('duplicate active run') as Error & { code?: string };
        err.code = '23505';
        throw err;
      }
      const row: Row = {
        id: `run-${++idCounter}`,
        flow_id,
        account_id,
        user_id,
        contact_id,
        conversation_id,
        status: 'active',
        current_node_key,
        vars: {},
        reprompt_count: 0,
        last_prompt_message_id: null,
        started_at: new Date().toISOString(),
        last_advanced_at: new Date().toISOString(),
      };
      t('flow_runs').push(row);
      hooks.onInsert?.('flow_runs', row);
      return { rows: [structuredClone(row)] };
    }

    if (sql.includes('UPDATE public.flow_runs')) {
      if (failingTables.has('flow_runs')) throw new Error('flow_runs unavailable');
      const runs = t('flow_runs');
      if (sql.includes('SET last_prompt_message_id = $1 WHERE id = $2')) {
        const [msgId, runId] = params as [string | null, string];
        const hit = runs.filter((r) => r.id === runId);
        for (const r of hit) r.last_prompt_message_id = msgId;
        return { rows: [] };
      }
      if (
        sql.includes('SET status = $2, ended_at = now(), end_reason = $3') ||
        sql.includes("SET status = 'timed_out'")
      ) {
        const isTimedOut = sql.includes("SET status = 'timed_out'");
        const runId = params[0] as string;
        const status = isTimedOut ? 'timed_out' : (params[1] as string);
        const end_reason = isTimedOut ? (params[2] as string) : (params[2] as string);
        const hit = runs.filter((r) => r.id === runId && r.status === 'active');
        for (const r of hit) {
          r.status = status;
          r.end_reason = end_reason;
          hooks.onUpdate?.('flow_runs', { status, end_reason });
        }
        return { rows: hit.map((r) => ({ id: r.id })) };
      }
      if (sql.includes('SET current_node_key = $2, last_advanced_at = now()')) {
        const runId = params[0] as string;
        const nextKey = params[1] as string;
        const expected = params.length >= 3 ? (params[2] as string) : null;
        const hit = runs.filter(
          (r) =>
            r.id === runId &&
            r.status === 'active' &&
            (expected === null
              ? (r.current_node_key ?? null) === null
              : r.current_node_key === expected)
        );
        for (const r of hit) {
          r.current_node_key = nextKey;
          hooks.onUpdate?.('flow_runs', { current_node_key: nextKey });
        }
        return { rows: hit.map((r) => ({ id: r.id })) };
      }
      const isFallback = sql.includes('reprompt_count = $1');
      if (isFallback) {
        const reprompt = params[0] as number;
        const hasInbound = sql.includes('last_inbound_meta_message_id');
        const inboundId = hasInbound ? (params[1] as string) : undefined;
        const idxOffset = hasInbound ? 1 : 0;
        const runId = params[1 + idxOffset] as string;
        const expectedReprompt = params[2 + idxOffset] as number;
        const expectedNodeKey = params[3 + idxOffset] as string | null;
        const hit = runs.filter(
          (r) =>
            r.id === runId &&
            r.status === 'active' &&
            (r.reprompt_count ?? 0) === expectedReprompt &&
            (r.current_node_key ?? null) === expectedNodeKey &&
            (!hasInbound || r.last_inbound_meta_message_id !== inboundId)
        );
        for (const r of hit) {
          r.reprompt_count = reprompt;
          if (hasInbound) r.last_inbound_meta_message_id = inboundId;
          hooks.onUpdate?.('flow_runs', { reprompt_count: reprompt });
        }
        return { rows: hit.map((r) => ({ id: r.id })) };
      }
      const runId = params[params.length - 3] as string;
      const expectedNodeKey = params[params.length - 2] as string | null;
      const expectedSeq = params[params.length - 1] as number;
      const hit = runs.filter(
        (r) =>
          r.id === runId &&
          r.status === 'active' &&
          (r.current_node_key ?? null) === expectedNodeKey &&
          Number(r.transition_seq ?? 0) === Number(expectedSeq)
      );
      if (hit.length > 0) {
        const patch: Row = {};
        const setPart = sql.split('SET ')[1]?.split(' WHERE ')[0] ?? '';
        for (const colExpr of setPart.split(',').map((s) => s.trim())) {
          if (colExpr.startsWith('transition_seq')) {
            patch.transition_seq = Number(hit[0].transition_seq ?? 0) + 1;
            continue;
          }
          const [col, valExpr] = colExpr.split('=').map((s) => s.trim());
          const m = valExpr?.match(/^\$(\d+)/);
          if (m) {
            const v = params[Number(m[1]) - 1];
            patch[col] = col === 'vars' && typeof v === 'string' ? JSON.parse(v) : v;
          }
        }
        for (const r of hit) Object.assign(r, patch);
        hooks.onUpdate?.('flow_runs', patch);
      }
      return { rows: hit.map((r) => ({ id: r.id })) };
    }

    if (sql.includes('UPDATE public.flows')) {
      const [flowId] = params as [string];
      for (const r of t('flows')) {
        if (r.id === flowId) {
          r.execution_count = Number(r.execution_count ?? 0) + 1;
        }
      }
      hooks.onFlowExecutionCount?.(flowId);
      return { rows: [] };
    }

    if (sql.includes('FROM public.messages')) {
      const [wamid] = params as [string];
      const rows = t('messages').filter((r) => r.message_id === wamid);
      return { rows: rows.map((r) => structuredClone(r)) };
    }

    if (sql.includes('UPDATE public.conversations')) {
      return { rows: [] };
    }

    return { rows: [] };
  };
}
