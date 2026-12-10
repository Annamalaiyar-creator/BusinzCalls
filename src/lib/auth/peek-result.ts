export interface PeekOk {
  ok: true;
  account_name: string;
  role: 'owner' | 'admin' | 'manager' | 'agent' | 'employee' | 'viewer';
  expires_at: string;
  email?: string;
  invitee_name?: string | null;
}

export const PEEK_FAIL_REASONS = [
  'not_found',
  'revoked',
  'used',
  'expired',
  'rate_limited',
  'server_error',
] as const;

export type PeekFailReason = (typeof PEEK_FAIL_REASONS)[number];

export interface PeekFail {
  ok: false;
  reason: PeekFailReason;
}

export type PeekResult = PeekOk | PeekFail;

export const RETRYABLE_PEEK_FAIL_REASONS: ReadonlySet<PeekFailReason> = new Set(
  ['rate_limited', 'server_error']
);

function isPeekFailReason(value: unknown): value is PeekFailReason {
  return (
    typeof value === 'string' &&
    (PEEK_FAIL_REASONS as readonly string[]).includes(value)
  );
}

export function toPeekResult(status: number, body: unknown): PeekResult {
  if (status === 429) return { ok: false, reason: 'rate_limited' };
  if (typeof body === 'object' && body !== null) {
    const payload = body as Record<string, unknown>;
    if (payload.ok === true) {
      const accountName =
        typeof payload.account_name === 'string'
          ? payload.account_name
          : typeof payload.accountName === 'string'
            ? payload.accountName
            : '';
      const expiresAt =
        typeof payload.expires_at === 'string'
          ? payload.expires_at
          : typeof payload.expiresAt === 'string'
            ? payload.expiresAt
            : '';
      return {
        ok: true,
        account_name: accountName,
        role: (typeof payload.role === 'string' ? payload.role : 'agent') as PeekOk['role'],
        expires_at: expiresAt,
        ...(typeof payload.email === 'string' ? { email: payload.email } : {}),
        ...(payload.invitee_name !== undefined
          ? {
              invitee_name:
                typeof payload.invitee_name === 'string' ? payload.invitee_name : null,
            }
          : {}),
      };
    }
    if (payload.ok === false && isPeekFailReason(payload.reason)) {
      return { ok: false, reason: payload.reason };
    }
  }
  return { ok: false, reason: 'server_error' };
}
