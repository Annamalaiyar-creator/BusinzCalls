import { NextResponse } from 'next/server';

import { getActiveNativeSession } from '@/lib/auth/session';
import { query } from '@/lib/db/pool';
import { hasMinRole, isAccountRole, type AccountRole } from './roles';
import {
  hasPermission,
  type AccessMode,
  type PermissionKey,
  type PermissionMap,
} from './permissions';
import { resolveUserAccessProfile } from './employees';
import { getT } from '@/lib/i18n/translate';
import { ConnectionAccessError } from '@/lib/whatsapp/connections';

const t = getT('LibErrors.auth');

export class UnauthorizedError extends Error {
  readonly status = 401 as const;
  constructor(message = t('unauthorized')) {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends Error {
  readonly status = 403 as const;
  constructor(message = t('forbidden')) {
    super(message);
    this.name = 'ForbiddenError';
  }
}

export function toErrorResponse(err: unknown): NextResponse {
  if (err instanceof UnauthorizedError || err instanceof ForbiddenError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  if (err instanceof ConnectionAccessError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.status }
    );
  }
  console.error('[toErrorResponse] uncategorized error:', err);
  return NextResponse.json({ error: t('internal') }, { status: 500 });
}

export interface AccountContext {
  userId: string;
  accountId: string;
  role: AccountRole;
  account: { id: string; name: string };
}

/**
 * Resolve the caller's user + account + role from the native HTTP-only session
 * and PostgreSQL.
 */
export async function getCurrentAccount(): Promise<AccountContext> {
  const session = await getActiveNativeSession();
  if (!session) {
    throw new UnauthorizedError();
  }

  let profileRow: { account_id: string | null; account_role: string | null } | undefined;
  try {
    const res = await query<{ account_id: string | null; account_role: string | null }>(
      `SELECT account_id, account_role
       FROM public.profiles
       WHERE user_id = $1
       LIMIT 1`,
      [session.userId]
    );
    profileRow = res.rows[0];
  } catch (error) {
    console.error('[getCurrentAccount] profile fetch error:', error);
    throw new ForbiddenError(t('loadContext'));
  }

  if (!profileRow || !profileRow.account_id || !profileRow.account_role) {
    throw new ForbiddenError(t('notLinked'));
  }

  let effectiveAccountId = profileRow.account_id;
  let effectiveRoleRaw = profileRow.account_role;

  // Multi-company support: when session.accountId differs from the default profile
  // workspace, verify explicit membership in account_memberships.
  if (session.accountId && session.accountId !== profileRow.account_id) {
    const mRes = await query<{ role: string }>(
      `SELECT role FROM public.account_memberships
       WHERE user_id = $1 AND account_id = $2 AND is_active = true
       LIMIT 1`,
      [session.userId, session.accountId]
    ).catch(() => ({ rows: [] as Array<{ role: string }> }));

    if (mRes.rows.length === 0) {
      throw new ForbiddenError('Not an active member of the selected workspace');
    }
    effectiveAccountId = session.accountId;
    effectiveRoleRaw = mRes.rows[0].role;
  }

  if (!isAccountRole(effectiveRoleRaw)) {
    throw new ForbiddenError(`Unknown account role: ${effectiveRoleRaw}`);
  }

  let accountRow: { id: string; name: string; status?: string } | undefined;
  try {
    const res = await query<{ id: string; name: string; status?: string }>(
      `SELECT id, name, status
       FROM public.accounts
       WHERE id = $1
       LIMIT 1`,
      [effectiveAccountId]
    );
    accountRow = res.rows[0];
  } catch (accountErr) {
    console.error('[getCurrentAccount] account fetch error:', accountErr);
    throw new ForbiddenError(t('loadContext'));
  }

  if (!accountRow) {
    throw new ForbiddenError(t('notLinked'));
  }
  if (accountRow.status === 'suspended' || accountRow.status === 'cancelled') {
    throw new ForbiddenError('Company access is suspended');
  }

  return {
    userId: session.userId,
    accountId: effectiveAccountId,
    role: effectiveRoleRaw,
    account: { id: accountRow.id, name: accountRow.name },
  };
}

export async function requireRole(min: AccountRole): Promise<AccountContext> {
  const ctx = await getCurrentAccount();
  if (!hasMinRole(ctx.role, min)) {
    throw new ForbiddenError(t('requiresRole', { min: t(`roleNames.${min}`) }));
  }
  return ctx;
}

export interface EmployeeAccountContext extends AccountContext {
  accessMode: AccessMode;
  permissions: PermissionMap;
  assignedWhatsappConfigIds: string[];
}

export async function getCurrentEmployeeContext(): Promise<EmployeeAccountContext> {
  const ctx = await getCurrentAccount();
  const profile = await resolveUserAccessProfile({
    accountId: ctx.accountId,
    userId: ctx.userId,
    fallbackRole: ctx.role,
  });

  if (profile.accessMode === 'whatsapp_only') {
    throw new ForbiddenError(
      'This employee is configured for WhatsApp Only mode and does not have BusinzCalls dashboard login access.'
    );
  }

  return {
    ...ctx,
    role: profile.role,
    accessMode: profile.accessMode,
    permissions: profile.permissions,
    assignedWhatsappConfigIds: profile.assignedWhatsappConfigIds,
  };
}

export async function requirePermission(
  permission: PermissionKey
): Promise<EmployeeAccountContext> {
  const ctx = await getCurrentEmployeeContext();
  if (!hasPermission(ctx.permissions, permission)) {
    throw new ForbiddenError(`Missing required permission: ${permission}`);
  }
  return ctx;
}
