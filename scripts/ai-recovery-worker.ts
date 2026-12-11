#!/usr/bin/env node
/**
 * Standalone BusinzCalls AI Accounting Recovery Worker (M9.2.4 O05).
 *
 * Compiled to `dist/worker/ai-recovery-worker.cjs` via `npm run build:worker`
 * so runtime requires only `node` (zero `npx`, zero `tsx`, zero runtime installs).
 */
import { closePool, validatePoolIdentity } from '@/lib/db/pool';
import {
  getAiAccountingOutboxMetrics,
  startAiAccountingRecoveryLoop,
} from '@/lib/ai/recovery-worker';

function log(event: Record<string, unknown>): void {
  console.info(
    JSON.stringify({
      component: 'ai-recovery-worker-main',
      ts: new Date().toISOString(),
      ...event,
    })
  );
}

let activeHandle: ReturnType<typeof startAiAccountingRecoveryLoop> | null = null;
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log({ event: 'shutting_down', signal });
  if (activeHandle) {
    await activeHandle.stop().catch(() => {});
  }
  await closePool().catch(() => {});
  log({ event: 'stopped' });
  process.exit(0);
}

// O05: Register shutdown handlers BEFORE any async startup work.
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));

async function main(): Promise<void> {
  if (process.env.AI_RECOVERY_WORKER_ENABLED !== 'true') {
    log({
      event: 'disabled',
      message: 'Set AI_RECOVERY_WORKER_ENABLED=true to run recovery worker.',
    });
    process.exit(0);
  }
  if (process.env.REQUIRE_SEPARATE_DB_ROLES !== 'true') {
    throw new Error('REQUIRE_SEPARATE_DB_ROLES=true is mandatory for standalone recovery worker.');
  }
  const workerUrl = process.env.WORKER_DATABASE_URL;
  const expectedDb = process.env.EXPECTED_DATABASE_NAME;
  if (!workerUrl || !expectedDb) {
    throw new Error('WORKER_DATABASE_URL and EXPECTED_DATABASE_NAME are required.');
  }

  // Validate exact database identity & restricted role before entering loop
  await validatePoolIdentity('worker');

  const intervalMs = Math.max(100, Number(process.env.AI_RECOVERY_INTERVAL_MS) || 15_000);
  const batchSize = Math.min(100, Math.max(1, Number(process.env.AI_RECOVERY_BATCH_SIZE) || 20));
  const staleMs = Math.max(5_000, Number(process.env.AI_RECOVERY_STALE_MS) || 5 * 60_000);
  const leaseSeconds = Math.max(10, Number(process.env.AI_RECOVERY_LEASE_SECONDS) || 30);
  const workerId = process.env.AI_RECOVERY_WORKER_ID || `recovery-standalone:${process.pid}`;

  log({ event: 'starting', workerId, expectedDb, intervalMs, batchSize, staleMs, leaseSeconds });
  const initialMetrics = await getAiAccountingOutboxMetrics(staleMs);
  log({ event: 'metrics', ...initialMetrics });

  activeHandle = startAiAccountingRecoveryLoop({
    workerId,
    intervalMs,
    batchSize,
    staleMs,
    leaseSeconds,
    onLog: log,
  });

  // Periodic operational metrics emit (including terminal failures)
  const metricsTimer = setInterval(() => {
    void getAiAccountingOutboxMetrics(staleMs)
      .then((m) => log({ event: 'metrics', ...m }))
      .catch((err) =>
        log({
          event: 'metrics_error',
          error: err instanceof Error ? err.message.slice(0, 200) : 'metrics_error',
        })
      );
  }, Math.max(intervalMs, 30_000));
  if (typeof metricsTimer.unref === 'function') metricsTimer.unref();

  // Run one cycle immediately on startup
  await activeHandle.runOnce();

  // Keep standalone process alive when idle (unref'd timers alone would exit!)
  await new Promise<void>(() => {});
}

main().catch(async (err) => {
  console.error(
    JSON.stringify({
      component: 'ai-recovery-worker-main',
      event: 'fatal',
      error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
    })
  );
  await closePool().catch(() => {});
  process.exit(1);
});
