import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { query } from '@/lib/db/pool';
import { isMockedPool, runServiceQuery, runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { checkRunTimeout, markRunTimedOut } from '@/lib/flows/timeout';

const TIMEOUT_SWEEP_PAGE_SIZE = 500;
const TIMEOUT_SWEEP_MAX_PAGES = 20;

interface TimedOutRunRow {
  id: string;
  account_id?: string;
  last_advanced_at: string;
  fallback_policy: unknown;
}

export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET;
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 });
  }
  const supplied = request.headers.get('x-cron-secret') ?? '';
  const suppliedBuf = Buffer.from(supplied);
  const expectedBuf = Buffer.from(expected);
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const now = new Date();
  let swept = 0;

  for (let page = 0; page < TIMEOUT_SWEEP_MAX_PAGES; page += 1) {
    let rows: TimedOutRunRow[];
    try {
      const res = isMockedPool()
        ? await query<TimedOutRunRow>(
            `SELECT r.id, r.last_advanced_at::text AS last_advanced_at, f.fallback_policy
             FROM public.flow_runs r
             INNER JOIN public.flows f ON f.id = r.flow_id
             WHERE r.status = 'active'
               AND r.last_advanced_at <= $1::timestamptz - (
                 COALESCE((f.fallback_policy->>'on_timeout_hours')::numeric, 24) * interval '1 hour'
               )
             ORDER BY r.last_advanced_at ASC
             LIMIT $2`,
            [now.toISOString(), TIMEOUT_SWEEP_PAGE_SIZE]
          )
        : await runServiceQuery<TimedOutRunRow & Record<string, unknown>>(
            'worker',
            `SELECT id, account_id, last_advanced_at, fallback_policy
             FROM public.list_timed_out_flow_runs($1::timestamptz, $2)`,
            [now.toISOString(), TIMEOUT_SWEEP_PAGE_SIZE]
          );
      rows = res.rows;
    } catch (error) {
      console.error('[flows-cron] timed-out run scan failed:', error);
      return NextResponse.json(
        { error: error instanceof Error ? error.message : String(error), swept },
        { status: 500 }
      );
    }

    let sweptThisPage = 0;
    for (const r of rows) {
      const check = checkRunTimeout(r.last_advanced_at, r.fallback_policy, now);
      if (!check.timedOut) continue;
      const marked = r.account_id
        ? await runWithTenantScopeSafe({ accountId: r.account_id }, () =>
            markRunTimedOut(r.id, check, 'stale_sweep', now)
          )
        : await markRunTimedOut(r.id, check, 'stale_sweep', now);
      if (marked) {
        sweptThisPage += 1;
      }
    }
    swept += sweptThisPage;

    if (rows.length < TIMEOUT_SWEEP_PAGE_SIZE || sweptThisPage === 0) break;
  }

  return NextResponse.json({ swept });
}
