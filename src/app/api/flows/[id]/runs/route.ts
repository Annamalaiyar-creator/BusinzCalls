import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';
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

  const { rows: flowRows } = await query<{ id: string; name: string }>(
    `SELECT id, name FROM public.flows WHERE id = $1 AND account_id = $2 LIMIT 1`,
    [id, accountId]
  );
  const flow = flowRows[0];
  if (!flow) {
    return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
  }

  let runs: Array<{ id: string } & Record<string, unknown>>;
  try {
    const res = await query<{ id: string } & Record<string, unknown>>(
      `SELECT r.id, r.status, r.current_node_key,
              r.started_at::text AS started_at,
              r.last_advanced_at::text AS last_advanced_at,
              r.ended_at::text AS ended_at,
              r.end_reason, r.vars, r.reprompt_count,
              CASE
                WHEN c.id IS NOT NULL THEN json_build_object('id', c.id, 'name', c.name, 'phone', c.phone)
                ELSE NULL
              END AS contact
       FROM public.flow_runs r
       LEFT JOIN public.contacts c ON c.id = r.contact_id
       WHERE r.flow_id = $1 AND r.account_id = $2
       ORDER BY r.started_at DESC
       LIMIT 50`,
      [id, accountId]
    );
    runs = res.rows;
  } catch (runsErr) {
    return NextResponse.json(
      { error: runsErr instanceof Error ? runsErr.message : String(runsErr) },
      { status: 500 }
    );
  }

  const runIds = runs.map((r) => r.id);
  let events: Array<{
    flow_run_id: string;
    event_type: string;
    node_key: string | null;
    payload: Record<string, unknown>;
    created_at: string;
  }> = [];

  if (runIds.length > 0) {
    try {
      const res = await withTenantTransaction({ accountId }, (client) =>
        client.query<{
          flow_run_id: string;
          event_type: string;
          node_key: string | null;
          payload: Record<string, unknown>;
          created_at: string;
        }>(
          `SELECT flow_run_id, event_type, node_key, payload, created_at::text AS created_at
           FROM public.flow_run_events
           WHERE flow_run_id = ANY($1::uuid[])
           ORDER BY created_at ASC`,
          [runIds]
        )
      );
      events = res.rows;
    } catch (evsErr) {
      console.error(
        '[flows-runs] events fetch failed:',
        evsErr instanceof Error ? evsErr.message : evsErr
      );
    }
  }

  return NextResponse.json({
    flow,
    runs,
    events,
  });
}
