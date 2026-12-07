import { AiError } from './types';

interface BucketState {
  timestamps: number[];
  queue: Promise<void>;
}

const buckets = new Map<string, BucketState>();

function getEnvNumber(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

export function getProviderRateLimitConfig() {
  return {
    maxRequestsPerMinute: getEnvNumber('AI_PROVIDER_MAX_RPM', 20),
    maxRetries: getEnvNumber('AI_PROVIDER_MAX_RETRIES', 2),
    baseBackoffMs: getEnvNumber('AI_PROVIDER_BASE_BACKOFF_MS', 1500),
    maxBackoffMs: getEnvNumber('AI_PROVIDER_MAX_BACKOFF_MS', 15000),
  };
}

function getBucket(key: string): BucketState {
  let state = buckets.get(key);
  if (!state) {
    state = { timestamps: [], queue: Promise.resolve() };
    buckets.set(key, state);
  }
  return state;
}

export function resetProviderRateLimitsForTests(): void {
  buckets.clear();
}

/**
 * Per-workspace & per-provider sliding-window request queue + bounded
 * exponential backoff with jitter on 429 rate_limited errors.
 * Never retries permanent failures (401/403/400/blocked_url).
 */
export async function withProviderRateLimitAndRetry<T>(params: {
  accountId?: string;
  provider: string;
  fn: () => Promise<T>;
}): Promise<T> {
  const cfg = getProviderRateLimitConfig();
  const bucketKey = `${params.accountId || 'global'}:${params.provider}`;
  const bucket = getBucket(bucketKey);

  const acquireSlot = async (): Promise<void> => {
    const prev = bucket.queue;
    let release!: () => void;
    bucket.queue = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      const now = Date.now();
      const windowStart = now - 60_000;
      bucket.timestamps = bucket.timestamps.filter((t) => t > windowStart);
      if (bucket.timestamps.length >= cfg.maxRequestsPerMinute) {
        const oldest = bucket.timestamps[0];
        const waitMs = Math.max(50, oldest + 60_000 - now);
        await new Promise((r) => setTimeout(r, waitMs));
        const after = Date.now() - 60_000;
        bucket.timestamps = bucket.timestamps.filter((t) => t > after);
      }
      bucket.timestamps.push(Date.now());
    } finally {
      release();
    }
  };

  let lastErr: unknown;
  for (let attempt = 0; attempt <= cfg.maxRetries; attempt++) {
    await acquireSlot();
    try {
      return await params.fn();
    } catch (err) {
      lastErr = err;
      const isRateLimited = err instanceof AiError && err.code === 'rate_limited';
      if (!isRateLimited || attempt === cfg.maxRetries) {
        throw err;
      }
      const retryAfter = err instanceof AiError && err.retryAfterMs ? err.retryAfterMs : 0;
      const expDelay = Math.min(cfg.maxBackoffMs, cfg.baseBackoffMs * Math.pow(2, attempt));
      const jitter = Math.floor(Math.random() * 400);
      const waitMs = Math.max(retryAfter, expDelay + jitter);
      await new Promise((r) => setTimeout(r, Math.min(cfg.maxBackoffMs, waitMs)));
    }
  }
  throw lastErr;
}
