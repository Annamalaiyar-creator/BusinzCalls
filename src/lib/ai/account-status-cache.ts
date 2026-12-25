export interface AiAccountStatus {
  autoReplyOn: boolean;
}

export const AI_ACCOUNT_STATUS_TTL_MS = 30_000;

const statusCache = new Map<
  string,
  { status: AiAccountStatus; expiresAt: number }
>();

export function invalidateAiAccountStatus(accountId?: string): void {
  if (accountId) statusCache.delete(accountId);
  else statusCache.clear();
}

export async function fetchAiAccountStatus(
  accountId: string,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now
): Promise<AiAccountStatus> {
  const cached = statusCache.get(accountId);
  if (cached && cached.expiresAt > now()) return cached.status;
  try {
    const res = await fetchImpl('/api/ai/config', { cache: 'no-store' });
    if (!res.ok) return { autoReplyOn: false };
    const j = await res.json();
    const configLive = !!(
      j?.configured &&
      j?.is_active &&
      j?.auto_reply_enabled &&
      j?.reply_mode !== 'disabled'
    );

    // If the workspace uses multi-agent setup and has agents defined,
    // only report auto-reply active when at least one agent is active & not disabled.
    let agentLive = true;
    if (configLive) {
      try {
        const agRes = await fetchImpl('/api/ai/agents', { cache: 'no-store' });
        if (agRes.ok) {
          const agJson = await agRes.json();
          const list = Array.isArray(agJson?.agents) ? agJson.agents : [];
          if (list.length > 0) {
            agentLive = list.some(
              (a: { is_active?: boolean; reply_mode?: string }) =>
                a?.is_active === true && a?.reply_mode !== 'disabled'
            );
          }
        }
      } catch {
        // Keep configLive fallback if agents endpoint is unavailable
      }
    }

    const status = { autoReplyOn: configLive && agentLive };
    statusCache.set(accountId, {
      status,
      expiresAt: now() + AI_ACCOUNT_STATUS_TTL_MS,
    });
    return status;
  } catch {
    return { autoReplyOn: false };
  }
}
