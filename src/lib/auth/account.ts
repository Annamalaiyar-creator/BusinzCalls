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
  if (!isAccountRole(profileRow.account_role)) {
    throw new ForbiddenError(`Unknown account role: ${profileRow.account_role}`);
  }

  let accountRow: { id: string; name: string } | undefined;
  try {
    const res = await query<{ id: string; name: string }>(
      `SELECT id, name
       FROM public.accounts
       WHERE id = $1
       LIMIT 1`,
      [profileRow.account_id]
    );
    accountRow = res.rows[0];
  } catch (accountErr) {
    console.error('[getCurrentAccount] account fetch error:', accountErr);
    throw new ForbiddenError(t('loadContext'));
  }

  if (!accountRow) {
    throw new ForbiddenError(t('notLinked'));
  }

  return {
    userId: session.userId,
    accountId: profileRow.account_id,
    role: profileRow.account_role,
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
