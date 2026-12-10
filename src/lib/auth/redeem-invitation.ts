import { runServiceQuery } from '@/lib/db/tenant-query';

export interface RedeemResult {
  status: number;
  errorMessage?: string;
  userId?: string;
  accountId?: string;
  role?: string;
  email?: string;
}

interface RedeemRow {
  status: number;
  error_message: string | null;
  user_id: string | null;
  account_id: string | null;
  role: string | null;
  email: string | null;
}

function mapRedeemRow(row: RedeemRow | undefined): RedeemResult {
  if (!row) {
    return { status: 500, errorMessage: 'Invitation redemption failed.' };
  }
  if (row.status !== 200 && row.status !== 201) {
    return {
      status: row.status,
      errorMessage: row.error_message ?? 'Invitation redemption failed.',
    };
  }
  return {
    status: row.status,
    userId: row.user_id ?? undefined,
    accountId: row.account_id ?? undefined,
    role: row.role ?? undefined,
    email: row.email ?? undefined,
  };
}

/**
 * Atomically redeems an invitation for a brand-new user (supporting both
 * workspace Owner invitations created by Super Admin and standard member invites).
 * Prevents replay, expired, or revoked acceptance via `SELECT ... FOR UPDATE`.
 */
export async function redeemInvitationForNewUser(params: {
  tokenHash: string;
  emailInput: string | null;
  passwordHash: string;
  fullName: string | null;
}): Promise<RedeemResult> {
  const { rows } = await runServiceQuery<RedeemRow & Record<string, unknown>>(
    'auth',
    `SELECT * FROM public.redeem_invitation_new_user_v2($1, $2, $3, $4)`,
    [params.tokenHash, params.emailInput, params.passwordHash, params.fullName]
  );
  return mapRedeemRow(rows[0]);
}

/**
 * Atomically redeems an invitation for an already-authenticated user.
 * Enforces email match and preserves existing workspaces/data.
 */
export async function redeemInvitationForExistingUser(params: {
  tokenHash: string;
  userId: string;
  userEmail: string;
}): Promise<RedeemResult> {
  const { rows } = await runServiceQuery<RedeemRow & Record<string, unknown>>(
    'auth',
    `SELECT * FROM public.redeem_invitation_existing_user_v2($1, $2, $3)`,
    [params.tokenHash, params.userId, params.userEmail]
  );
  return mapRedeemRow(rows[0]);
}
