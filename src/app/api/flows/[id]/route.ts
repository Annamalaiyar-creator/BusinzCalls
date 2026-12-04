import { NextResponse } from 'next/server';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';
import { validateFlowForActivation } from '@/lib/flows/validate';
import { MAX_FLOW_TIMEOUT_HOURS } from '@/lib/flows/types';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  let accountId: string;
  try {
    const ctx = await getCurrentAccount();
    accountId = ctx.accountId;
  } catch (err) {
    return toErrorResponse(err);
  }

  const [{ rows: flowRows }, { rows: nodes }] = await Promise.all([
    query(`SELECT * FROM public.flows WHERE id = $1 AND account_id = $2 LIMIT 1`, [
      id,
      accountId,
    ]),
    query(
      `SELECT * FROM public.flow_nodes WHERE flow_id = $1 ORDER BY created_at ASC`,
      [id]
    ),
  ]);
  const flow = flowRows[0];
  if (!flow) {
    return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
  }
  return NextResponse.json({ flow, nodes });
}

interface PutBody {
  name?: string;
  description?: string | null;
  trigger_type?: 'keyword' | 'first_inbound_message' | 'manual';
  trigger_config?: Record<string, unknown>;
  entry_node_id?: string | null;
  fallback_policy?: Record<string, unknown>;
  nodes?: Array<{
    node_key: string;
    node_type: string;
    config: Record<string, unknown>;
    position_x?: number;
    position_y?: number;
  }>;
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;

  let accountId: string;
  let userId: string;
  try {
    const ctx = await requireRole('agent');
    accountId = ctx.accountId;
    userId = ctx.userId;
  } catch (err) {
    return toErrorResponse(err);
  }

  const { rows: ownedRows } = await query<{ id: string }>(
    `SELECT id FROM public.flows WHERE id = $1 AND account_id = $2 LIMIT 1`,
    [id, accountId]
  );
  if (ownedRows.length === 0) {
    return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
  }

  const body = (await request.json().catch(() => null)) as PutBody | null;
  if (!body) {
    return NextResponse.json(
      { error: t('common.invalidJson') },
      { status: 400 }
    );
  }
  if (body.name !== undefined && !body.name.trim()) {
    return NextResponse.json({ error: t('flows.nameEmpty') }, { status: 400 });
  }

  if (!isValidFallbackPolicy(body.fallback_policy)) {
    return NextResponse.json(
      {
        error: t('flows.timeoutHoursInvalid', { max: MAX_FLOW_TIMEOUT_HOURS }),
      },
      { status: 400 }
    );
  }

  const activeBlockers = await validateIfActive(accountId, id, body);
  if (activeBlockers) {
    return NextResponse.json(
      { error: t('flows.cannotSaveActive'), issues: activeBlockers },
      { status: 422 }
    );
  }

  const setClauses = ['updated_at = now()'];
  const values: unknown[] = [];
  const addPatch = (col: string, val: unknown, cast = '') => {
    values.push(val);
    setClauses.push(`${col} = $${values.length}${cast}`);
  };
  if (body.name !== undefined) addPatch('name', body.name.trim());
  if (body.description !== undefined) addPatch('description', body.description);
  if (body.trigger_type !== undefined)
    addPatch('trigger_type', body.trigger_type);
  if (body.trigger_config !== undefined)
    addPatch('trigger_config', JSON.stringify(body.trigger_config), '::jsonb');
  if (body.entry_node_id !== undefined)
    addPatch('entry_node_id', body.entry_node_id);
  if (body.fallback_policy !== undefined)
    addPatch(
      'fallback_policy',
      JSON.stringify(body.fallback_policy),
      '::jsonb'
    );

  try {
    await withTenantTransaction({ accountId, userId }, async (client) => {
      values.push(id, accountId);
      await client.query(
        `UPDATE public.flows
         SET ${setClauses.join(', ')}
         WHERE id = $${values.length - 1} AND account_id = $${values.length}`,
        values
      );

      if (body.nodes !== undefined) {
        await client.query(`DELETE FROM public.flow_nodes WHERE flow_id = $1`, [
          id,
        ]);
        for (const n of body.nodes) {
          await client.query(
            `INSERT INTO public.flow_nodes (
               flow_id, node_key, node_type, config, position_x, position_y
             ) VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
            [
              id,
              n.node_key,
              n.node_type,
              JSON.stringify(n.config ?? {}),
              n.position_x ?? 0,
              n.position_y ?? 0,
            ]
          );
        }
      }
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }

  const [{ rows: flowRows }, { rows: nodes }] = await Promise.all([
    query(`SELECT * FROM public.flows WHERE id = $1 AND account_id = $2 LIMIT 1`, [
      id,
      accountId,
    ]),
    query(
      `SELECT * FROM public.flow_nodes WHERE flow_id = $1 ORDER BY created_at ASC`,
      [id]
    ),
  ]);
  return NextResponse.json({ flow: flowRows[0] ?? null, nodes });
}

function isValidFallbackPolicy(policy: unknown): boolean {
  if (policy === undefined) return true;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy))
    return false;
  const hours = (policy as { on_timeout_hours?: unknown }).on_timeout_hours;
  if (hours === undefined) return true;
  return (
    typeof hours === 'number' &&
    Number.isFinite(hours) &&
    hours > 0 &&
    hours <= MAX_FLOW_TIMEOUT_HOURS
  );
}

async function validateIfActive(
  accountId: string,
  flowId: string,
  body: PutBody
): Promise<ReturnType<typeof validateFlowForActivation> | null> {
  const { rows: currentRows } = await query<{
    name: string;
    status: string;
    trigger_type: 'keyword' | 'first_inbound_message' | 'manual';
    trigger_config: Record<string, unknown> | null;
    entry_node_id: string | null;
  }>(
    `SELECT name, status, trigger_type, trigger_config, entry_node_id
     FROM public.flows
     WHERE id = $1 AND account_id = $2
     LIMIT 1`,
    [flowId, accountId]
  );
  const current = currentRows[0];
  if (!current || current.status !== 'active') return null;

  const nodes =
    body.nodes ??
    (
      await query<{
        node_key: string;
        node_type: string;
        config: Record<string, unknown>;
      }>(
        `SELECT node_key, node_type, config FROM public.flow_nodes WHERE flow_id = $1`,
        [flowId]
      )
    ).rows;

  const issues = validateFlowForActivation(
    {
      name: body.name !== undefined ? body.name.trim() : current.name,
      trigger_type: body.trigger_type ?? current.trigger_type,
      trigger_config: body.trigger_config ?? current.trigger_config ?? {},
      entry_node_id:
        body.entry_node_id !== undefined
          ? body.entry_node_id
          : current.entry_node_id,
    },
    nodes
  );
  return issues.some((i) => i.severity === 'error') ? issues : null;
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;

  let accountId: string;
  try {
    const ctx = await requireRole('agent');
    accountId = ctx.accountId;
  } catch (err) {
    return toErrorResponse(err);
  }

  try {
    const { rows } = await query<{ id: string }>(
      `DELETE FROM public.flows WHERE id = $1 AND account_id = $2 RETURNING id`,
      [id, accountId]
    );
    if (rows.length === 0) {
      return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}
