import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { query } from '@/lib/db/pool';
import { isMockedPool, runServiceQuery, runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import {
  claimPendingExecution,
  expireAwaitingReplies,
  requeueStalledExecutions,
  resumePendingExecution,
} from '@/lib/automations/engine';
import type { AutomationContext } from '@/lib/automations/engine';
import { checkCompanyOutboundEligibility } from '@/lib/entitlements/service';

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

  const expired = await expireAwaitingReplies();
  const requeued = await requeueStalledExecutions();

  let due: Array<Record<string, unknown>>;
  try {
    const res = isMockedPool()
      ? await query<Record<string, unknown>>(
          `SELECT * FROM public.automation_pending_executions
           WHERE status = 'pending' AND run_at <= now()
           ORDER BY run_at ASC
           LIMIT 50`
        )
      : await runServiceQuery<Record<string, unknown>>(
          'worker',
          `SELECT * FROM public.list_due_automation_executions(50)`
        );
    due = res.rows;
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }

  if (due.length === 0)
    return NextResponse.json({ processed: 0, expired, requeued });

  let processed = 0;
  for (const row of due) {
    const accountId = row.account_id as string;
    const eligibility = await checkCompanyOutboundEligibility(accountId);
    if (!eligibility.allowed) continue;
    await runWithTenantScopeSafe({ accountId }, async () => {
      if (!(await claimPendingExecution(row.id as string))) return;

      await resumePendingExecution({
        id: row.id as string,
        automation_id: row.automation_id as string,
        account_id: accountId,
        user_id: row.user_id as string,
        contact_id: (row.contact_id as string | null) ?? null,
        log_id: (row.log_id as string | null) ?? null,
        parent_step_id: (row.parent_step_id as string | null) ?? null,
        branch: (row.branch as 'yes' | 'no' | null) ?? null,
        next_step_position: row.next_step_position as number,
        parked_step_id: (row.parked_step_id as string | null) ?? null,
        context: (row.context as AutomationContext) ?? {},
      });
      processed++;
    });
  }

  return NextResponse.json({ processed, expired, requeued });
}
