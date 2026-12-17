import { NextResponse } from 'next/server';
import { withPermission, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { listWorkspaceTeams, upsertWorkspaceTeam } from '@/lib/auth/teams';

export async function GET() {
  try {
    return await withPermission('members.manage', async (ctx) => {
      const teams = await listWorkspaceTeams(ctx.accountId);
      return NextResponse.json({ teams });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withPermission('members.manage', async (ctx) => {
    const body = await request.json().catch(() => null);
    if (!body || typeof body.name !== 'string' || !body.name.trim()) {
      return NextResponse.json({ error: 'Team name is required' }, { status: 400 });
    }

    const teamId = await upsertWorkspaceTeam({
      accountId: ctx.accountId,
      actorUserId: ctx.userId,
      name: body.name,
      description: typeof body.description === 'string' ? body.description : null,
      managerEmployeeId:
        typeof body.manager_employee_id === 'string' && body.manager_employee_id.trim()
          ? body.manager_employee_id.trim()
          : null,
      whatsappAssignments: Array.isArray(body.whatsapp_assignments)
        ? body.whatsapp_assignments
        : undefined,
    });

      return NextResponse.json({ success: true, teamId }, { status: 201 });
    });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes('does not belong') ||
        err.message.includes('inactive') ||
        err.message.includes('required'))
    ) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withPermission('members.manage', async (ctx) => {
    const body = await request.json().catch(() => null);
    if (!body || typeof body.team_id !== 'string' || typeof body.name !== 'string') {
      return NextResponse.json(
        { error: 'team_id and name are required' },
        { status: 400 }
      );
    }

    const teamId = await upsertWorkspaceTeam({
      accountId: ctx.accountId,
      actorUserId: ctx.userId,
      teamId: body.team_id,
      name: body.name,
      description: typeof body.description === 'string' ? body.description : null,
      managerEmployeeId:
        typeof body.manager_employee_id === 'string' && body.manager_employee_id.trim()
          ? body.manager_employee_id.trim()
          : null,
      isArchived: typeof body.is_archived === 'boolean' ? body.is_archived : undefined,
      whatsappAssignments: Array.isArray(body.whatsapp_assignments)
        ? body.whatsapp_assignments
        : undefined,
    });

      return NextResponse.json({ success: true, teamId });
    });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes('does not belong') ||
        err.message.includes('inactive') ||
        err.message.includes('required'))
    ) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return toErrorResponse(err);
  }
}
