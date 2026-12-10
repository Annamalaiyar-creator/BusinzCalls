import { getPool } from '@/lib/db/pool';

export interface RedeemResult {
  status: number;
  errorMessage?: string;
  userId?: string;
  accountId?: string;
  role?: string;
  email?: string;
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
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');

    const invRes = await client.query<{
      id: string;
      account_id: string;
      email: string;
      role: string;
      invitee_name: string | null;
      expires_at: string;
      accepted_at: string | null;
      redeemed_at: string | null;
      revoked_at: string | null;
    }>(
      `SELECT id, account_id, email, role, invitee_name,
              expires_at::text, accepted_at::text, redeemed_at::text, revoked_at::text
       FROM public.account_invitations
       WHERE token_hash = $1
       LIMIT 1
       FOR UPDATE`,
      [params.tokenHash]
    );

    const inv = invRes.rows[0];
    if (!inv) {
      await client.query('ROLLBACK');
      return { status: 404, errorMessage: 'Invitation not found.' };
    }
    if (inv.revoked_at) {
      await client.query('ROLLBACK');
      return { status: 410, errorMessage: 'This invitation has been revoked.' };
    }
    if (inv.accepted_at || inv.redeemed_at) {
      await client.query('ROLLBACK');
      return { status: 410, errorMessage: 'This invitation has already been accepted.' };
    }
    if (new Date(inv.expires_at).getTime() <= Date.now()) {
      await client.query('ROLLBACK');
      return { status: 410, errorMessage: 'This invitation has expired.' };
    }

    const targetEmail = inv.email.trim().toLowerCase();
    const normalizedInput = params.emailInput?.trim().toLowerCase() ?? '';
    if (!normalizedInput || normalizedInput !== targetEmail) {
      await client.query('ROLLBACK');
      return {
        status: 403,
        errorMessage: 'Email does not match the invited recipient.',
      };
    }

    const existingUser = await client.query<{ id: string }>(
      `SELECT id FROM public.users WHERE lower(email) = $1 LIMIT 1`,
      [targetEmail]
    );
    if (existingUser.rows.length > 0) {
      await client.query('ROLLBACK');
      return {
        status: 409,
        errorMessage:
          'An account with this email already exists. Please sign in first to accept this invitation.',
      };
    }

    const displayName =
      params.fullName || inv.invitee_name || targetEmail.split('@')[0];

    const userIns = await client.query<{ id: string }>(
      `INSERT INTO public.users (email, password_hash)
       VALUES ($1, $2)
       RETURNING id`,
      [targetEmail, params.passwordHash]
    );
    const userId = userIns.rows[0].id;

    await client.query(
      `SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)`,
      [inv.account_id, userId]
    );

    await client.query(
      `INSERT INTO public.profiles (user_id, account_id, account_role, full_name, email)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, inv.account_id, inv.role, displayName, targetEmail]
    );

    await client.query(
      `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
       VALUES ($1, $2, $3, true)
       ON CONFLICT (account_id, user_id) DO UPDATE SET role = EXCLUDED.role, is_active = true`,
      [inv.account_id, userId, inv.role]
    );

    await client.query(
      `INSERT INTO public.workspace_employees (
         account_id, user_id, full_name, email, role, access_mode
       ) VALUES (
         $1, $2, $3, $4,
         CASE WHEN $5 IN ('owner','admin','manager') THEN $5 ELSE 'employee' END,
         CASE WHEN $5 IN ('owner','admin','manager') THEN 'full_access' ELSE 'limited_access' END
       )
       ON CONFLICT DO NOTHING`,
      [inv.account_id, userId, displayName, targetEmail, inv.role]
    ).catch(() => {});

    if (inv.role === 'owner') {
      await client.query(
        `UPDATE public.accounts
         SET owner_user_id = COALESCE(owner_user_id, $2),
             trial_starts_at = CASE
               WHEN access_type = 'free_trial'
                 AND trial_start_policy = 'on_owner_accept'
                 AND trial_starts_at IS NULL
                 AND trial_ends_at IS NULL
                 AND status NOT IN ('suspended', 'cancelled')
               THEN now()
               ELSE trial_starts_at
             END,
             trial_ends_at = CASE
               WHEN access_type = 'free_trial'
                 AND trial_start_policy = 'on_owner_accept'
                 AND trial_starts_at IS NULL
                 AND trial_ends_at IS NULL
                 AND status NOT IN ('suspended', 'cancelled')
               THEN now() + (COALESCE(trial_days, 14) || ' days')::interval
               ELSE trial_ends_at
             END,
             trial_grace_ends_at = CASE
               WHEN access_type = 'free_trial'
                 AND trial_start_policy = 'on_owner_accept'
                 AND trial_starts_at IS NULL
                 AND trial_ends_at IS NULL
                 AND status NOT IN ('suspended', 'cancelled')
                 AND COALESCE(trial_grace_days, 0) > 0
               THEN now() + ((COALESCE(trial_days, 14) + trial_grace_days) || ' days')::interval
               ELSE trial_grace_ends_at
             END,
             updated_at = now()
         WHERE id = $1`,
        [inv.account_id, userId]
      );
    }

    await client.query(
      `UPDATE public.account_invitations
       SET accepted_at = now(), redeemed_at = now()
       WHERE id = $1`,
      [inv.id]
    );

    await client.query('COMMIT');
    return {
      status: 201,
      userId,
      accountId: inv.account_id,
      role: inv.role,
      email: targetEmail,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Atomically redeems an invitation for an already-authenticated existing user.
 * Verifies identity matches the intended recipient, NEVER overwrites passwords,
 * and grants membership ONLY for the invited company.
 */
export async function redeemInvitationForExistingUser(params: {
  tokenHash: string;
  userId: string;
  userEmail: string;
}): Promise<RedeemResult> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');

    const invRes = await client.query<{
      id: string;
      account_id: string;
      email: string;
      role: string;
      invitee_name: string | null;
      expires_at: string;
      accepted_at: string | null;
      redeemed_at: string | null;
      revoked_at: string | null;
    }>(
      `SELECT id, account_id, email, role, invitee_name,
              expires_at::text, accepted_at::text, redeemed_at::text, revoked_at::text
       FROM public.account_invitations
       WHERE token_hash = $1
       LIMIT 1
       FOR UPDATE`,
      [params.tokenHash]
    );

    const inv = invRes.rows[0];
    if (!inv) {
      await client.query('ROLLBACK');
      return { status: 404, errorMessage: 'Invitation not found.' };
    }
    if (inv.revoked_at) {
      await client.query('ROLLBACK');
      return { status: 410, errorMessage: 'This invitation has been revoked.' };
    }
    if (inv.accepted_at || inv.redeemed_at) {
      await client.query('ROLLBACK');
      return { status: 410, errorMessage: 'This invitation has already been accepted.' };
    }
    if (new Date(inv.expires_at).getTime() <= Date.now()) {
      await client.query('ROLLBACK');
      return { status: 410, errorMessage: 'This invitation has expired.' };
    }

    const targetEmail = inv.email.trim().toLowerCase();
    if (params.userEmail.trim().toLowerCase() !== targetEmail) {
      await client.query('ROLLBACK');
      return {
        status: 403,
        errorMessage: 'Signed-in account email does not match the invitation recipient.',
      };
    }

    await client.query(
      `SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)`,
      [inv.account_id, params.userId]
    );

    await client.query(
      `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
       VALUES ($1, $2, $3, true)
       ON CONFLICT (account_id, user_id) DO UPDATE SET role = EXCLUDED.role, is_active = true`,
      [inv.account_id, params.userId, inv.role]
    );

    await client.query(
      `INSERT INTO public.workspace_employees (
         account_id, user_id, full_name, email, role, access_mode
       ) VALUES (
         $1, $2, $3, $4,
         CASE WHEN $5 IN ('owner','admin','manager') THEN $5 ELSE 'employee' END,
         CASE WHEN $5 IN ('owner','admin','manager') THEN 'full_access' ELSE 'limited_access' END
       )
       ON CONFLICT DO NOTHING`,
      [
        inv.account_id,
        params.userId,
        inv.invitee_name || targetEmail,
        targetEmail,
        inv.role,
      ]
    ).catch(() => {});

    if (inv.role === 'owner') {
      await client.query(
        `UPDATE public.accounts
         SET owner_user_id = COALESCE(owner_user_id, $2),
             trial_starts_at = CASE
               WHEN access_type = 'free_trial'
                 AND trial_start_policy = 'on_owner_accept'
                 AND trial_starts_at IS NULL
                 AND trial_ends_at IS NULL
                 AND status NOT IN ('suspended', 'cancelled')
               THEN now()
               ELSE trial_starts_at
             END,
             trial_ends_at = CASE
               WHEN access_type = 'free_trial'
                 AND trial_start_policy = 'on_owner_accept'
                 AND trial_starts_at IS NULL
                 AND trial_ends_at IS NULL
                 AND status NOT IN ('suspended', 'cancelled')
               THEN now() + (COALESCE(trial_days, 14) || ' days')::interval
               ELSE trial_ends_at
             END,
             trial_grace_ends_at = CASE
               WHEN access_type = 'free_trial'
                 AND trial_start_policy = 'on_owner_accept'
                 AND trial_starts_at IS NULL
                 AND trial_ends_at IS NULL
                 AND status NOT IN ('suspended', 'cancelled')
                 AND COALESCE(trial_grace_days, 0) > 0
               THEN now() + ((COALESCE(trial_days, 14) + trial_grace_days) || ' days')::interval
               ELSE trial_grace_ends_at
             END,
             updated_at = now()
         WHERE id = $1`,
        [inv.account_id, params.userId]
      );
    }

    await client.query(
      `UPDATE public.account_invitations
       SET accepted_at = now(), redeemed_at = now()
       WHERE id = $1`,
      [inv.id]
    );

    await client.query('COMMIT');
    return {
      status: 200,
      userId: params.userId,
      accountId: inv.account_id,
      role: inv.role,
      email: targetEmail,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
