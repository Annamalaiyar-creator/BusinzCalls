import { query } from '@/lib/db/pool';
import { runWithTenantContext } from '@/lib/db/tenant-query';
import { resolveFallbackPolicy } from './fallback';

const MS_PER_HOUR = 1000 * 60 * 60;

export interface RunTimeoutCheck {
  timedOut: boolean;
  ageHours: number;
  policyHours: number;
}

export function checkRunTimeout(
  lastAdvancedAt: string,
  fallbackPolicy: unknown,
  now: Date
): RunTimeoutCheck {
  const policyHours = resolveFallbackPolicy(fallbackPolicy).on_timeout_hours;
  const lastAdvancedMs = new Date(lastAdvancedAt).getTime();
  const ageHours = Number.isFinite(lastAdvancedMs)
    ? (now.getTime() - lastAdvancedMs) / MS_PER_HOUR
    : 0;
  return { timedOut: ageHours >= policyHours, ageHours, policyHours };
}

export async function markRunTimedOut(
  runId: string,
  check: RunTimeoutCheck,
  reason: string,
  now: Date
): Promise<boolean> {
  const { rows: updated } = await query<{ id: string; account_id: string }>(
    `UPDATE public.flow_runs
     SET status = 'timed_out',
         ended_at = $2,
         end_reason = $3
     WHERE id = $1 AND status = 'active'
     RETURNING id, account_id`,
    [runId, now.toISOString(), reason]
  );

  if (updated.length === 0) return false;

  await runWithTenantContext(updated[0].account_id, (q) =>
    q(
      `INSERT INTO public.flow_run_events (flow_run_id, event_type, payload)
       VALUES ($1, 'timeout', $2::jsonb)`,
      [
        runId,
        JSON.stringify({
          age_hours: Math.round(check.ageHours * 10) / 10,
          policy_hours: check.policyHours,
        }),
      ]
    )
  );
  return true;
}
