import type { PoolClient } from 'pg';
import { query, withTenantTransaction } from '@/lib/db/pool';
import { isAccountRole, type AccountRole } from './roles';
import {
  isAccessMode,
  resolveEffectivePermissions,
  type AccessMode,
  type PermissionMap,
} from './permissions';
import {
  recordWorkspaceAccessAudit,
  validateReportingManager,
  validateWorkspaceWhatsappIds,
  type WhatsappAccessLevel,
} from './teams';

export interface WorkspaceEmployee {
  id: string;
  account_id: string;
  user_id: string | null;
  employee_code: string | null;
  full_name: string;
  email: string | null;
  phone: string | null;
  role: 'owner' | 'admin' | 'manager' | 'employee';
  access_mode: AccessMode;
  permissions: Partial<Record<string, boolean>>;
  effective_permissions: PermissionMap;
  assigned_whatsapp_config_ids: string[];
  department: string | null;
  branch: string | null;
  reporting_manager_id: string | null;
  reporting_manager_name?: string | null;
  team_id: string | null;
  team_name?: string | null;
  managed_employee_ids: string[];
  is_active: boolean;
  has_login: boolean;
  last_activity_at: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

interface EmployeeRow {
  id: string;
  account_id: string;
  user_id: string | null;
  employee_code?: string | null;
  full_name: string;
  email: string | null;
  phone: string | null;
  role: string;
  access_mode: string;
  permissions: Record<string, unknown> | null;
  assigned_whatsapp_config_ids: string[] | null;
  department?: string | null;
  branch?: string | null;
  reporting_manager_id?: string | null;
  reporting_manager_name?: string | null;
  team_id?: string | null;
  team_name?: string | null;
  managed_employee_ids?: string[] | null;
  is_active: boolean;
  last_activity_at?: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

function mapEmployeeRow(row: EmployeeRow): WorkspaceEmployee {
  const role: WorkspaceEmployee['role'] =
    row.role === 'owner' ||
    row.role === 'admin' ||
    row.role === 'manager' ||
    row.role === 'employee'
      ? row.role
      : 'employee';
  const accessMode: AccessMode = isAccessMode(row.access_mode)
    ? row.access_mode
    : 'limited_access';
  const rawPerms =
    row.permissions && typeof row.permissions === 'object' ? row.permissions : {};
  const permissions: Partial<Record<string, boolean>> = {};
  for (const [k, v] of Object.entries(rawPerms)) {
    if (typeof v === 'boolean') permissions[k] = v;
  }

  const effective = resolveEffectivePermissions({
    role,
    accessMode,
    customPermissions: permissions,
  });

  return {
    id: row.id,
    account_id: row.account_id,
    user_id: row.user_id,
    employee_code: row.employee_code ?? null,
    full_name: row.full_name,
    email: row.email,
    phone: row.phone,
    role,
    access_mode: accessMode,
    permissions,
    effective_permissions: effective,
    assigned_whatsapp_config_ids: Array.isArray(row.assigned_whatsapp_config_ids)
      ? row.assigned_whatsapp_config_ids
      : [],
    department: row.department ?? null,
    branch: row.branch ?? null,
    reporting_manager_id: row.reporting_manager_id ?? null,
    reporting_manager_name: row.reporting_manager_name ?? null,
    team_id: row.team_id ?? null,
    team_name: row.team_name ?? null,
    managed_employee_ids: Array.isArray(row.managed_employee_ids)
      ? row.managed_employee_ids
      : [],
    is_active: row.is_active,
    has_login: Boolean(row.user_id) && accessMode !== 'whatsapp_only',
    last_activity_at: row.last_activity_at ?? null,
    notes: row.notes,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function listWorkspaceEmployees(params: {
  accountId: string;
  client?: PoolClient;
}): Promise<WorkspaceEmployee[]> {
  const exec = params.client
    ? (sql: string, values: unknown[]) => params.client!.query<EmployeeRow>(sql, values)
    : (sql: string, values: unknown[]) => query<EmployeeRow>(sql, values);

  const res = await exec(
    `SELECT e.id, e.account_id, e.user_id, e.employee_code, e.full_name, e.email, e.phone,
            e.role, e.access_mode, e.permissions, e.assigned_whatsapp_config_ids,
            e.department, e.branch, e.reporting_manager_id::text,
            mgr.full_name AS reporting_manager_name,
            e.team_id::text, t.name AS team_name,
            e.managed_employee_ids, e.is_active, e.last_activity_at::text, e.notes,
            e.created_at::text, e.updated_at::text
     FROM public.workspace_employees e
     LEFT JOIN public.workspace_employees mgr ON mgr.id = e.reporting_manager_id
     LEFT JOIN public.workspace_teams t ON t.id = e.team_id
     WHERE e.account_id = $1
     ORDER BY
       CASE e.role
         WHEN 'owner' THEN 1
         WHEN 'admin' THEN 2
         WHEN 'manager' THEN 3
         ELSE 4
       END,
       e.created_at ASC`,
    [params.accountId]
  );
  return res.rows.map(mapEmployeeRow);
}

export async function resolveUserAccessProfile(params: {
  accountId: string;
  userId: string;
  fallbackRole: AccountRole;
}): Promise<{
  role: AccountRole;
  accessMode: AccessMode;
  permissions: PermissionMap;
  assignedWhatsappConfigIds: string[];
}> {
  const { accountId, userId, fallbackRole } = params;
  const empRes = await query<{
    role: string;
    access_mode: string;
    permissions: Record<string, unknown> | null;
    assigned_whatsapp_config_ids: string[] | null;
    is_active: boolean;
  }>(
    `SELECT role, access_mode, permissions, assigned_whatsapp_config_ids, is_active
     FROM public.workspace_employees
     WHERE account_id = $1 AND user_id = $2
     LIMIT 1`,
    [accountId, userId]
  ).catch(() => ({ rows: [] as never[] }));

  const row = empRes.rows[0];
  const resolvedRole: AccountRole =
    row && isAccountRole(row.role) ? row.role : fallbackRole;
  const accessMode: AccessMode =
    row && isAccessMode(row.access_mode)
      ? row.access_mode
      : resolvedRole === 'owner' || resolvedRole === 'admin' || resolvedRole === 'manager'
        ? 'full_access'
        : 'limited_access';

  if (row && !row.is_active) {
    return {
      role: resolvedRole,
      accessMode: 'whatsapp_only',
      permissions: resolveEffectivePermissions({
        role: resolvedRole,
        accessMode: 'whatsapp_only',
      }),
      assignedWhatsappConfigIds: [],
    };
  }

  return {
    role: resolvedRole,
    accessMode,
    permissions: resolveEffectivePermissions({
      role: resolvedRole,
      accessMode,
      customPermissions: row?.permissions ?? null,
    }),
    assignedWhatsappConfigIds: Array.isArray(row?.assigned_whatsapp_config_ids)
      ? row.assigned_whatsapp_config_ids
      : [],
  };
}

export async function syncEmployeeWhatsappAssignments(params: {
  accountId: string;
  userId: string;
  whatsappConfigIds: string[];
  accessLevels?: Record<string, WhatsappAccessLevel>;
  client: PoolClient;
}): Promise<void> {
  const { accountId, userId, whatsappConfigIds, accessLevels, client } = params;
  await client.query(
    `DELETE FROM public.whatsapp_account_assignments
     WHERE account_id = $1 AND user_id = $2`,
    [accountId, userId]
  );

  for (const configId of whatsappConfigIds) {
    const rawLevel = accessLevels?.[configId];
    const level: WhatsappAccessLevel =
      rawLevel === 'read_only' || rawLevel === 'manage' ? rawLevel : 'reply';
    await client.query(
      `INSERT INTO public.whatsapp_account_assignments (account_id, whatsapp_config_id, user_id, access_level)
       SELECT $1, wc.id, $3, $4
       FROM public.whatsapp_config wc
       WHERE wc.id = $2 AND wc.account_id = $1
       ON CONFLICT (whatsapp_config_id, user_id) DO UPDATE SET access_level = EXCLUDED.access_level`,
      [accountId, configId, userId, level]
    );
  }
}

export async function upsertWorkspaceEmployee(params: {
  accountId: string;
  actorUserId: string;
  employeeId?: string;
  userId?: string | null;
  employeeCode?: string | null;
  fullName: string;
  email?: string | null;
  phone?: string | null;
  role: 'admin' | 'manager' | 'employee';
  accessMode: AccessMode;
  permissions?: Partial<Record<string, boolean>>;
  assignedWhatsappConfigIds?: string[];
  whatsappAccessLevels?: Record<string, WhatsappAccessLevel>;
  department?: string | null;
  branch?: string | null;
  reportingManagerId?: string | null;
  teamId?: string | null;
  managedEmployeeIds?: string[];
  isActive?: boolean;
  notes?: string | null;
}): Promise<WorkspaceEmployee> {
  return withTenantTransaction(
    { accountId: params.accountId, userId: params.actorUserId },
    async (client) => {
      const configIds = Array.from(new Set(params.assignedWhatsappConfigIds ?? []));
      const managedIds = Array.from(new Set(params.managedEmployeeIds ?? []));
      const permsJson = JSON.stringify(params.permissions ?? {});

      await validateWorkspaceWhatsappIds({
        accountId: params.accountId,
        whatsappConfigIds: configIds,
        client,
      });

      if (params.reportingManagerId) {
        await validateReportingManager({
          accountId: params.accountId,
          employeeId: params.employeeId ?? null,
          reportingManagerId: params.reportingManagerId,
          client,
        });
      }

      if (params.teamId) {
        const teamRes = await client.query<{ id: string; is_archived: boolean }>(
          `SELECT id, is_archived FROM public.workspace_teams
           WHERE id = $1 AND account_id = $2 LIMIT 1`,
          [params.teamId, params.accountId]
        );
        if (!teamRes.rows[0] || teamRes.rows[0].is_archived) {
          throw new Error('Selected team does not exist or is archived.');
        }
      }

      let previousRow: EmployeeRow | null = null;
      let savedRow: EmployeeRow;
      if (params.employeeId) {
        const prevRes = await client.query<EmployeeRow>(
          `SELECT id, account_id, user_id, employee_code, full_name, email, phone, role, access_mode,
                  permissions, assigned_whatsapp_config_ids, department, branch, reporting_manager_id::text,
                  team_id::text, managed_employee_ids, is_active, last_activity_at::text, notes,
                  created_at::text, updated_at::text
           FROM public.workspace_employees
           WHERE id = $1 AND account_id = $2
           LIMIT 1 FOR UPDATE`,
          [params.employeeId, params.accountId]
        );
        previousRow = prevRes.rows[0] ?? null;
        if (!previousRow) {
          throw new Error('Employee not found');
        }

        // Last-owner protection: never deactivate the last active owner
        if (previousRow.role === 'owner' && params.isActive === false) {
          const ownerCountRes = await client.query<{ count: string }>(
            `SELECT count(*)::text AS count
             FROM public.workspace_employees
             WHERE account_id = $1 AND role = 'owner' AND is_active = true AND id <> $2`,
            [params.accountId, params.employeeId]
          );
          if (Number(ownerCountRes.rows[0]?.count ?? 0) === 0) {
            throw new Error(
              'Cannot deactivate the last active company owner. Transfer ownership first.'
            );
          }
        }

        const res = await client.query<EmployeeRow>(
          `UPDATE public.workspace_employees
           SET full_name = $3,
               email = $4,
               phone = $5,
               role = CASE WHEN role = 'owner' THEN 'owner' ELSE $6 END,
               access_mode = CASE WHEN role = 'owner' THEN 'full_access' ELSE $7 END,
               permissions = $8::jsonb,
               assigned_whatsapp_config_ids = $9::uuid[],
               is_active = COALESCE($10, is_active),
               notes = $11,
               department = COALESCE($12, department),
               branch = COALESCE($13, branch),
               managed_employee_ids = $14::uuid[],
               employee_code = COALESCE($15, employee_code),
               reporting_manager_id = $16,
               team_id = $17,
               updated_at = now()
           WHERE id = $1 AND account_id = $2
           RETURNING id, account_id, user_id, employee_code, full_name, email, phone, role, access_mode,
                     permissions, assigned_whatsapp_config_ids, department, branch, reporting_manager_id::text,
                     team_id::text, managed_employee_ids, is_active, last_activity_at::text, notes,
                     created_at::text, updated_at::text`,
          [
            params.employeeId,
            params.accountId,
            params.fullName,
            params.email ?? null,
            params.phone ?? null,
            params.role,
            params.accessMode,
            permsJson,
            configIds,
            params.isActive ?? true,
            params.notes ?? null,
            params.department ?? null,
            params.branch ?? null,
            managedIds,
            params.employeeCode?.trim() || null,
            params.reportingManagerId ?? null,
            params.teamId ?? null,
          ]
        );
        savedRow = res.rows[0];
      } else {
        // Prevent duplicate employee by email within same workspace
        if (params.email?.trim()) {
          const dupRes = await client.query<{ id: string }>(
            `SELECT id FROM public.workspace_employees
             WHERE account_id = $1 AND lower(email) = $2 LIMIT 1`,
            [params.accountId, params.email.trim().toLowerCase()]
          );
          if (dupRes.rows[0]) {
            throw new Error('An employee with this email already exists in this workspace.');
          }
        }

        const res = await client.query<EmployeeRow>(
          `INSERT INTO public.workspace_employees (
             account_id, user_id, employee_code, full_name, email, phone, role, access_mode,
             permissions, assigned_whatsapp_config_ids, is_active, notes,
             department, branch, reporting_manager_id, team_id, managed_employee_ids
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::uuid[], $11, $12, $13, $14, $15, $16, $17::uuid[])
           RETURNING id, account_id, user_id, employee_code, full_name, email, phone, role, access_mode,
                     permissions, assigned_whatsapp_config_ids, department, branch, reporting_manager_id::text,
                     team_id::text, managed_employee_ids, is_active, last_activity_at::text, notes,
                     created_at::text, updated_at::text`,
          [
            params.accountId,
            params.userId ?? null,
            params.employeeCode?.trim() || null,
            params.fullName,
            params.email ?? null,
            params.phone ?? null,
            params.role,
            params.accessMode,
            permsJson,
            configIds,
            params.isActive ?? true,
            params.notes ?? null,
            params.department ?? null,
            params.branch ?? null,
            params.reportingManagerId ?? null,
            params.teamId ?? null,
            managedIds,
          ]
        );
        savedRow = res.rows[0];
      }

      if (savedRow.user_id) {
        if (savedRow.role !== 'owner') {
          await client.query(
            `UPDATE public.profiles
             SET account_role = $3,
                 access_mode = $4,
                 permissions = $5::jsonb,
                 updated_at = now()
             WHERE account_id = $1 AND user_id = $2`,
            [params.accountId, savedRow.user_id, savedRow.role, savedRow.access_mode, permsJson]
          );
          await client.query(
            `UPDATE public.account_memberships
             SET role = $3,
                 is_active = $4,
                 updated_at = now()
             WHERE account_id = $1 AND user_id = $2`,
            [params.accountId, savedRow.user_id, savedRow.role, savedRow.is_active]
          ).catch(() => {});
        }
        if (savedRow.access_mode === 'whatsapp_only' || !savedRow.is_active) {
          // Revoke sessions ONLY for this workspace so other company memberships stay intact
          await client.query(
            `UPDATE public.user_sessions
             SET revoked_at = now()
             WHERE user_id = $1 AND account_id = $2 AND revoked_at IS NULL`,
            [savedRow.user_id, params.accountId]
          ).catch(() => {});
          await client.query(
            `DELETE FROM public.member_presence WHERE user_id = $1 AND account_id = $2`,
            [savedRow.user_id, params.accountId]
          ).catch(() => {});
        }
        await syncEmployeeWhatsappAssignments({
          accountId: params.accountId,
          userId: savedRow.user_id,
          whatsappConfigIds: configIds,
          accessLevels: params.whatsappAccessLevels,
          client,
        });
      }

      await recordWorkspaceAccessAudit({
        accountId: params.accountId,
        actorUserId: params.actorUserId,
        action: params.employeeId
          ? previousRow?.is_active && !savedRow.is_active
            ? 'employee.deactivated'
            : !previousRow?.is_active && savedRow.is_active
              ? 'employee.reactivated'
              : 'employee.updated'
          : 'employee.created',
        resourceType: 'workspace_employee',
        resourceId: savedRow.id,
        previousValue: previousRow
          ? {
              role: previousRow.role,
              accessMode: previousRow.access_mode,
              isActive: previousRow.is_active,
              teamId: previousRow.team_id ?? null,
              reportingManagerId: previousRow.reporting_manager_id ?? null,
            }
          : {},
        newValue: {
          role: savedRow.role,
          accessMode: savedRow.access_mode,
          isActive: savedRow.is_active,
          teamId: savedRow.team_id ?? null,
          reportingManagerId: savedRow.reporting_manager_id ?? null,
          whatsappCount: configIds.length,
        },
        client,
      });

      return mapEmployeeRow(savedRow);
    }
  );
}
