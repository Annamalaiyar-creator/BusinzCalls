import { runServiceQuery } from '@/lib/db/tenant-query';
import { processAiAccountingOutboxBatch } from './request-manager';

export interface AiOutboxMetrics {
  pending: number;
  stale: number;
  terminalFailure: number;
  reconciled: number;
  released: number;
}

/**
 * Returns operational counts for `public.ai_accounting_outbox` using the
 * restricted `businzcalls_worker` role. Contains no credentials or customer data.
 */
export async function getAiAccountingOutboxMetrics(staleMs = 5 * 60_000): Promise<AiOutboxMetrics> {
  const cutoffIso = new Date(Date.now() - Math.max(0, staleMs)).toISOString();
  const res = await runServiceQuery<{
    pending: string;
    stale: string;
    terminal_failure: string;
    reconciled: string;
    released: string;
  }>(
    'worker',
    `SELECT
       count(*) FILTER (WHERE accounting_status = 'accounting_pending')::text AS pending,
       count(*) FILTER (WHERE accounting_status = 'reserved' AND updated_at <= $1::timestamptz)::text AS stale,
       count(*) FILTER (WHERE accounting_status = 'terminal_failure')::text AS terminal_failure,
       count(*) FILTER (WHERE accounting_status = 'reconciled')::text AS reconciled,
       count(*) FILTER (WHERE accounting_status = 'released')::text AS released
     FROM public.ai_accounting_outbox`,
    [cutoffIso]
  );
  const r = res.rows[0];
  return {
    pending: Number(r?.pending ?? 0),
    stale: Number(r?.stale ?? 0),
    terminalFailure: Number(r?.terminal_failure ?? 0),
    reconciled: Number(r?.reconciled ?? 0),
    released: Number(r?.released ?? 0),
  };
}

export interface RecoveryLoopHandle {
  stop: () => Promise<void>;
  runOnce: () => Promise<Awaited<ReturnType<typeof processAiAccountingOutboxBatch>> | null>;
}

/**
 * Starts a non-overlapping automatic recovery loop backed by
 * `public.ai_accounting_outbox`. Uses `businzcalls_worker` credentials only
 * and makes zero external AI provider calls.
 */
export function startAiAccountingRecoveryLoop(opts: {
  workerId?: string;
  intervalMs?: number;
  batchSize?: number;
  staleMs?: number;
  leaseSeconds?: number;
  onLog?: (event: Record<string, unknown>) => void;
} = {}): RecoveryLoopHandle {
  const workerId = opts.workerId ?? `recovery:${process.pid}`;
  const intervalMs = Math.max(50, opts.intervalMs ?? 15_000);
  const log =
    opts.onLog ??
    ((ev: Record<string, unknown>) => {
      console.info(JSON.stringify({ component: 'ai-recovery-worker', workerId, ...ev }));
    });

  let stopped = false;
  let running: Promise<Awaited<ReturnType<typeof processAiAccountingOutboxBatch>> | null> | null =
    null;

  const runOnce = async () => {
    if (running || stopped) return null;
    running = (async () => {
      try {
        const result = await processAiAccountingOutboxBatch(workerId, {
          limit: opts.batchSize ?? 20,
          staleMs: opts.staleMs ?? 5 * 60_000,
          leaseSeconds: opts.leaseSeconds ?? 30,
        });
        if (result.claimed > 0 || result.failed > 0 || result.fenced > 0) {
          log({ event: 'batch_processed', ...result });
        }
        return result;
      } catch (err) {
        log({
          event: 'batch_error',
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      } finally {
        running = null;
      }
    })();
    return running;
  };

  const timer = setInterval(() => {
    void runOnce();
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    runOnce,
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      if (running) await running;
    },
  };
}
