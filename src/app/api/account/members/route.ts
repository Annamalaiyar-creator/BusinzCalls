// ============================================================
// GET /api/account/members
//
// Lists every member of the caller's account. Any member can call
// it (the Members tab is shown to admins+, but agents/viewers see
// a read-only roster too).
//
// Field visibility
//   Sensitive fields (email) are returned only when the caller is
//   admin+. Agents and viewers see name + avatar + role + joined
//   date only. This mirrors the design decision from the planning
//   phase: "agent/viewer sees names only".
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentEmployeeContext, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { canManageMembers, isAccountRole } from '@/lib/auth/roles';
import { isRestrictedEmployeeView } from '@/lib/auth/permissions';
import type { AccountMember } from '@/types';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

interface ProfileRow {
  user_id: string;
  full_name: string | null;
  email: string | null;
  avatar_url: string | null;
  account_role: string;
  created_at: string;
}

export async function GET() {
  try {
    const ctx = await getCurrentEmployeeContext();
    return await runWithTenantScopeSafe(
      { accountId: ctx.accountId, userId: ctx.userId },
      async () => {
        if (
          isRestrictedEmployeeView({ role: ctx.role, accessMode: ctx.accessMode }) &&
          !ctx.permissions['members.manage'] &&
          !ctx.permissions['monitoring.view']
        ) {
          return NextResponse.json(
            { error: 'Restricted employees cannot list workspace members' },
            { status: 403 }
          );
        }

        let data: ProfileRow[];
        try {
          const res = await query<ProfileRow>(
            `SELECT user_id, full_name, email, avatar_url, account_role, created_at::text AS created_at
             FROM public.profiles
             WHERE account_id = $1
             ORDER BY created_at ASC`,
            [ctx.accountId]
          );
          data = res.rows;
        } catch (error) {
          console.error('[GET /api/account/members] fetch error:', error);
          return NextResponse.json(
            { error: t('account.members.loadFailed') },
            { status: 500 }
          );
        }

        const canSeeEmails = canManageMembers(ctx.role);

        const members: AccountMember[] = data.flatMap((row) => {
          // Defensive: the DB enum should never let an unknown role
          // through, but if a migration ever broadens the enum without
          // updating TS, skip the row rather than crash the page.
          if (!isAccountRole(row.account_role)) return [];
          return [
            {
              user_id: row.user_id,
              full_name: row.full_name ?? '',
              email: canSeeEmails ? row.email : null,
              avatar_url: row.avatar_url,
              role: row.account_role,
              joined_at: row.created_at,
            },
          ];
        });

        return NextResponse.json({ members });
      }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
