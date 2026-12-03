import { randomBytes } from 'node:crypto';
import type { AiConfig } from '@/lib/ai/types';

/**
 * One signed-in check per call instead of one per sentence: the database
 * round trips cost more than the AI does. Lives in this process's memory and
 * only ever holds the local model's setup, never a provider key.
 */
export interface LiveSession {
  userId: string;
  accountId: string;
  config: AiConfig;
  hasKnowledge: boolean;
}

/** Also how long someone removed from the account could keep testing. */
export const LIVE_SESSION_MS = 10 * 60_000;
const MAX_SESSIONS = 500;
export const LIVE_HEADER = 'x-callz-live';

type Store = Map<string, LiveSession & { expires: number }>;
// Shared between route bundles and kept across dev reloads.
const shared = globalThis as typeof globalThis & {
  __callzLiveSessions?: Store;
};
const store: Store = (shared.__callzLiveSessions ??= new Map());

export function createLiveSession(session: LiveSession): string {
  const now = Date.now();
  for (const [key, value] of store) if (value.expires <= now) store.delete(key);
  const oldest = store.keys().next().value;
  if (store.size >= MAX_SESSIONS && oldest) store.delete(oldest);
  const token = randomBytes(32).toString('base64url');
  store.set(token, { ...session, expires: now + LIVE_SESSION_MS });
  return token;
}

export function liveSession(request: Request): LiveSession | null {
  const found = store.get(request.headers.get(LIVE_HEADER) ?? '');
  return found && found.expires > Date.now() ? found : null;
}
