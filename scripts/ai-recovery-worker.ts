#!/usr/bin/env node
/**
 * Standalone BusinzCalls AI Accounting Recovery Worker (M9.2.4 Priority 4).
 *
 * Uses strictly restricted `businzcalls_worker` credentials (`WORKER_DATABASE_URL`)
 * to recover pending or stale rows in `public.ai_accounting_outbox`.
 * Never invokes external AI providers. Safe to run multiple instances concurrently.
 *
 * Required env:
 *   AI_RECOVERY_WORKER_ENABLED=true
 *   REQUIRE_SEPARATE_DB_ROLES=true
 *   WORKER_DATABASE_URL=postgresql://businzcalls_worker:...@.../db
 *   EXPECTED_DATABASE_NAME=<db>
 */
import { closePool, validatePoolIdentity } from '@/lib/db/pool';
import {
  getAiAccountingOutboxMetrics,
  startAiAccountingRecoveryLoop,
} from '@/lib/ai/recovery-worker';

function log(event: Record<string, unknown>): void {
  console.info(JSON.stringify({ component: 'ai-recovery-worker-main', ts: new Date().toISOString(), ...event }));
}

async function main(): Promise<void> {
  if (process.env.AI_RECOVERY_WORKER_ENABLED !== 'true') {
    log({ event: 'disabled', message: 'Set AI_RECOVERY_WORKER_ENABLED=true to run recovery worker.' });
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

  // Validate actual database identity & restricted role before entering loop
  await validatePoolIdentity('worker');

  const intervalMs = Math.max(250, Number(process.env.AI_RECOVERY_INTERVAL_MS) || 15_000);
  const batchSize = Math.min(100, Math.max(1, Number(process.env.AI_RECOVERY_BATCH_SIZE) || 20));
  const staleMs = Math.max(10_000, Number(process.env.AI_RECOVERY_STALE_MS) || 5 * 60_000);
  const leaseSeconds = Math.max(10, Number(process.env.AI_RECOVERY_LEASE_SECONDS) || 30);
  const workerId = process.env.AI_RECOVERY_WORKER_ID || `recovery-standalone:${process.pid}`;

  log({ event: 'starting', workerId, expectedDb, intervalMs, batchSize, staleMs, leaseSeconds });
  const initialMetrics = await getAiAccountingOutboxMetrics(staleMs);
  log({ event: 'metrics', ...initialMetrics });

  const handle = startAiAccountingRecoveryLoop({
    workerId,
    intervalMs,
    batchSize,
    staleMs,
    leaseSeconds,
    onLog: log,
  });

  // Run one cycle immediately on startup
  await handle.runOnce();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log({ event: 'shutting_down', signal });
    await handle.stop();
    await closePool().catch(() => {});
    log({ event: 'stopped' });
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

main().catch(async (err) => {
  console.error(
    JSON.stringify({
      component: 'ai-recovery-worker-main',
      event: 'fatal',
      error: err instanceof Error ? err.message : String(err),
    })
  );
  await closePool().catch(() => {});
  process.exit(1);
});
