import type { PoolClient } from 'pg';
import { query, withTenantTransaction } from '@/lib/db/pool';

export type WhatsappAccessLevel = 'read_only' | 'reply' | 'manage';

export interface WorkspaceTeam {
  id: string;
  account_id: string;
  name: string;
  description: string | null;
  manager_employee_id: string | null;
  manager_name: string | null;
  is_archived: boolean;
  member_count: number;
  whatsapp_assignments: Array<{
    whatsapp_config_id: string;
    display_name: string | null;
    access_level: WhatsappAccessLevel;
  }>;
  created_at: string;
  updated_at: string;
}

export async function recordWorkspaceAccessAudit(params: {
  accountId: string;
  actorUserId?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  previousValue?: Record<string, unknown>;
  newValue?: Record<string, unknown>;
  client?: PoolClient;
}): Promise<void> {
  const exec = params.client
    ? (sql: string, values: unknown[]) => params.client!.query(sql, values)
    : (sql: string, values: unknown[]) => query(sql, values);

  await exec(
    `INSERT INTO public.workspace_access_audit_logs (
       account_id, actor_user_id, action, resource_type, resource_id, previous_value, new_value
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
    [
      params.accountId,
      params.actorUserId ?? null,
      params.action,
      params.resourceType,
      params.resourceId ?? null,
      JSON.stringify(params.previousValue ?? {}),
      JSON.stringify(params.newValue ?? {}),
    ]
  ).catch(() => {});
}

/**
 * Validates that a reporting manager belongs to the same workspace, is active,
 * and does not introduce a cycle in the reporting hierarchy.
 */
export async function validateReportingManager(params: {
  accountId: string;
  employeeId?: string | null;
  reportingManagerId: string;
  client?: PoolClient;
}): Promise<void> {
  const exec = params.client
    ? <T extends Record<string, unknown>>(sql: string, values: unknown[]) =>
        params.client!.query<T>(sql, values)
    : <T extends Record<string, unknown>>(sql: string, values: unknown[]) =>
        query<T>(sql, values);

  if (params.employeeId && params.reportingManagerId === params.employeeId) {
    throw new Error('An employee cannot report to themselves.');
  }

  let cursor: string | null = params.reportingManagerId;
  const visited = new Set<string>();
  if (params.employeeId) visited.add(params.employeeId);

  for (let depth = 0; depth < 25 && cursor; depth += 1) {
    if (visited.has(cursor)) {
      throw new Error('Reporting hierarchy cycle detected.');
    }
    visited.add(cursor);

    const res: {
      rows: Array<{
        id: string;
        is_active: boolean;
        reporting_manager_id: string | null;
      }>;
    } = await exec<{
      id: string;
      is_active: boolean;
      reporting_manager_id: string | null;
    }>(
      `SELECT id, is_active, reporting_manager_id::text AS reporting_manager_id
       FROM public.workspace_employees
       WHERE id = $1 AND account_id = $2
       LIMIT 1`,
      [cursor, params.accountId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Reporting manager does not belong to this company.');
    }
    if (depth === 0 && !row.is_active) {
      throw new Error('Cannot assign an inactive employee as reporting manager.');
    }
    cursor = row.reporting_manager_id;
  }
}

export async function validateWorkspaceWhatsappIds(params: {
  accountId: string;
  whatsappConfigIds: string[];
  client?: PoolClient;
}): Promise<void> {
  if (params.whatsappConfigIds.length === 0) return;
  const exec = params.client
    ? <T extends Record<string, unknown>>(sql: string, values: unknown[]) =>
        params.client!.query<T>(sql, values)
    : <T extends Record<string, unknown>>(sql: string, values: unknown[]) =>
        query<T>(sql, values);

  const unique = Array.from(new Set(params.whatsappConfigIds));
  const res = await exec<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM public.whatsapp_config
     WHERE account_id = $1 AND id = ANY($2::uuid[])`,
    [params.accountId, unique]
  );
  if (Number(res.rows[0]?.count ?? 0) !== unique.length) {
    throw new Error('One or more WhatsApp accounts do not belong to this workspace.');
  }
}

export async function listWorkspaceTeams(accountId: string): Promise<WorkspaceTeam[]> {
  const res = await query<{
    id: string;
    account_id: string;
    name: string;
    description: string | null;
    manager_employee_id: string | null;
    manager_name: string | null;
    is_archived: boolean;
    member_count: string;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT t.id, t.account_id, t.name, t.description,
            t.manager_employee_id::text, m.full_name AS manager_name,
            t.is_archived,
            (SELECT count(*) FROM public.workspace_employees e WHERE e.team_id = t.id AND e.is_active = true)::text AS member_count,
            t.created_at::text, t.updated_at::text
     FROM public.workspace_teams t
     LEFT JOIN public.workspace_employees m ON m.id = t.manager_employee_id
     WHERE t.account_id = $1
     ORDER BY t.is_archived ASC, t.name ASC`,
    [accountId]
  );

  const waRes = await query<{
    team_id: string;
    whatsapp_config_id: string;
    display_name: string | null;
    access_level: WhatsappAccessLevel;
  }>(
    `SELECT twa.team_id::text, twa.whatsapp_config_id::text,
            wc.display_name, twa.access_level
     FROM public.team_whatsapp_accounts twa
     JOIN public.whatsapp_config wc ON wc.id = twa.whatsapp_config_id
     WHERE twa.account_id = $1`,
    [accountId]
  ).catch(() => ({ rows: [] as Array<{
    team_id: string;
    whatsapp_config_id: string;
    display_name: string | null;
    access_level: WhatsappAccessLevel;
  }> }));

  const byTeam = new Map<string, WorkspaceTeam['whatsapp_assignments']>();
  for (const row of waRes.rows) {
    const list = byTeam.get(row.team_id) ?? [];
    list.push({
      whatsapp_config_id: row.whatsapp_config_id,
      display_name: row.display_name,
      access_level: row.access_level,
    });
    byTeam.set(row.team_id, list);
  }

  return res.rows.map((r) => ({
    ...r,
    member_count: Number(r.member_count ?? 0),
    whatsapp_assignments: byTeam.get(r.id) ?? [],
  }));
}

export async function upsertWorkspaceTeam(params: {
  accountId: string;
  actorUserId: string;
  teamId?: string;
  name: string;
  description?: string | null;
  managerEmployeeId?: string | null;
  isArchived?: boolean;
  whatsappAssignments?: Array<{
    whatsapp_config_id: string;
    access_level?: WhatsappAccessLevel;
  }>;
}): Promise<string> {
  const name = params.name.trim();
  if (!name) throw new Error('Team name is required.');

  return withTenantTransaction(
    { accountId: params.accountId, userId: params.actorUserId },
    async (client) => {
      if (params.managerEmployeeId) {
        const mgrRes = await client.query<{ id: string; is_active: boolean }>(
          `SELECT id, is_active FROM public.workspace_employees
           WHERE id = $1 AND account_id = $2 LIMIT 1`,
          [params.managerEmployeeId, params.accountId]
        );
        if (!mgrRes.rows[0]) {
          throw new Error('Selected team manager does not belong to this company.');
        }
        if (!mgrRes.rows[0].is_active) {
          throw new Error('Cannot assign an inactive employee as team manager.');
        }
      }

      if (params.whatsappAssignments) {
        await validateWorkspaceWhatsappIds({
          accountId: params.accountId,
          whatsappConfigIds: params.whatsappAssignments.map((w) => w.whatsapp_config_id),
          client,
        });
      }

      let teamId = params.teamId;
      if (teamId) {
        await client.query(
          `UPDATE public.workspace_teams
           SET name = $1,
               description = $2,
               manager_employee_id = $3,
               is_archived = COALESCE($4, is_archived),
               updated_at = now()
           WHERE id = $5 AND account_id = $6`,
          [
            name,
            params.description?.trim() || null,
            params.managerEmployeeId || null,
            typeof params.isArchived === 'boolean' ? params.isArchived : null,
            teamId,
            params.accountId,
          ]
        );
      } else {
        const ins = await client.query<{ id: string }>(
          `INSERT INTO public.workspace_teams (
             account_id, name, description, manager_employee_id, created_by
           ) VALUES ($1, $2, $3, $4, $5)
           RETURNING id`,
          [
            params.accountId,
            name,
            params.description?.trim() || null,
            params.managerEmployeeId || null,
            params.actorUserId,
          ]
        );
        teamId = ins.rows[0].id;
      }

      if (params.whatsappAssignments) {
        await client.query(
          `DELETE FROM public.team_whatsapp_accounts WHERE account_id = $1 AND team_id = $2`,
          [params.accountId, teamId]
        );
        for (const item of params.whatsappAssignments) {
          const level: WhatsappAccessLevel =
            item.access_level === 'read_only' || item.access_level === 'manage'
              ? item.access_level
              : 'reply';
          await client.query(
            `INSERT INTO public.team_whatsapp_accounts (
               account_id, team_id, whatsapp_config_id, access_level
             ) VALUES ($1, $2, $3, $4)
             ON CONFLICT (team_id, whatsapp_config_id) DO UPDATE SET access_level = EXCLUDED.access_level`,
            [params.accountId, teamId, item.whatsapp_config_id, level]
          );
        }
      }

      await recordWorkspaceAccessAudit({
        accountId: params.accountId,
        actorUserId: params.actorUserId,
        action: params.teamId ? 'team.updated' : 'team.created',
        resourceType: 'workspace_team',
        resourceId: teamId,
        newValue: {
          name,
          managerEmployeeId: params.managerEmployeeId ?? null,
          isArchived: params.isArchived ?? false,
          whatsappCount: params.whatsappAssignments?.length ?? 0,
        },
        client,
      });

      return teamId;
    }
  );
}
