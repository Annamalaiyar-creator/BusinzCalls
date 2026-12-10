import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';
import { validateFlowForActivation } from '@/lib/flows/validate';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function POST(
  request: Request,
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

  const body = (await request.json().catch(() => null)) as {
    status?: 'draft' | 'active' | 'archived';
  } | null;
  const status = body?.status;
  if (!status || !['draft', 'active', 'archived'].includes(status)) {
    return NextResponse.json(
      { error: t('flows.statusInvalid') },
      { status: 400 }
    );
  }

  const { rows: flowRows } = await query<{
    id: string;
    name: string;
    trigger_type: 'keyword' | 'first_inbound_message' | 'manual';
    trigger_config: Record<string, unknown>;
    entry_node_id: string | null;
  }>(
    `SELECT id, name, trigger_type, trigger_config, entry_node_id
     FROM public.flows
     WHERE id = $1 AND account_id = $2
     LIMIT 1`,
    [id, accountId]
  );
  const flow = flowRows[0];
  if (!flow) {
    return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
  }

  if (status === 'active') {
    const { rows: nodes } = await withTenantTransaction({ accountId }, (client) =>
      client.query<{
        node_key: string;
        node_type: string;
        config: Record<string, unknown>;
      }>(
        `SELECT node_key, node_type, config
         FROM public.flow_nodes
         WHERE flow_id = $1`,
        [id]
      )
    );
    const issues = validateFlowForActivation(flow, nodes);
    const blockers = issues.filter((i) => i.severity === 'error');
    if (blockers.length > 0) {
      return NextResponse.json(
        {
          error: t('flows.cannotActivate'),
          issues,
        },
        { status: 422 }
      );
    }
  }

  let updated: Record<string, unknown> | null = null;
  try {
    const res = await query<Record<string, unknown>>(
      `UPDATE public.flows
       SET status = $1, updated_at = now()
       WHERE id = $2 AND account_id = $3
       RETURNING *`,
      [status, id, accountId]
    );
    updated = res.rows[0] ?? null;
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }

  if (status !== 'active') {
    try {
      await query(
        `UPDATE public.flow_runs
         SET status = 'cancelled', ended_at = now(), end_reason = $1
         WHERE flow_id = $2 AND account_id = $3 AND status = 'active'`,
        [`flow_${status}`, id, accountId]
      );
    } catch (runsErr) {
      console.error(
        '[flows] cancel active runs failed:',
        runsErr instanceof Error ? runsErr.message : runsErr
      );
    }
  }

  return NextResponse.json({ flow: updated });
}
