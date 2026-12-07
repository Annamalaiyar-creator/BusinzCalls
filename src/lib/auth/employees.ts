import type { PoolClient } from 'pg';
import { query, withTenantTransaction } from '@/lib/db/pool';
import { isAccountRole, type AccountRole } from './roles';
import {
  isAccessMode,
  resolveEffectivePermissions,
  type AccessMode,
  type PermissionMap,
} from './permissions';

export interface WorkspaceEmployee {
  id: string;
  account_id: string;
  user_id: string | null;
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
  managed_employee_ids: string[];
  is_active: boolean;
  has_login: boolean;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

interface EmployeeRow {
  id: string;
  account_id: string;
  user_id: string | null;
  full_name: string;
  email: string | null;
  phone: string | null;
  role: string;
  access_mode: string;
  permissions: Record<string, unknown> | null;
  assigned_whatsapp_config_ids: string[] | null;
  department?: string | null;
  branch?: string | null;
  managed_employee_ids?: string[] | null;
  is_active: boolean;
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
    managed_employee_ids: Array.isArray(row.managed_employee_ids)
      ? row.managed_employee_ids
      : [],
    is_active: row.is_active,
    has_login: Boolean(row.user_id) && accessMode !== 'whatsapp_only',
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
    `SELECT id, account_id, user_id, full_name, email, phone, role, access_mode,
            permissions, assigned_whatsapp_config_ids, department, branch, managed_employee_ids,
            is_active, notes, created_at::text, updated_at::text
     FROM public.workspace_employees
     WHERE account_id = $1
     ORDER BY
       CASE role
         WHEN 'owner' THEN 1
         WHEN 'admin' THEN 2
         WHEN 'manager' THEN 3
         ELSE 4
       END,
       created_at ASC`,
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
  client: PoolClient;
}): Promise<void> {
  const { accountId, userId, whatsappConfigIds, client } = params;
  await client.query(
    `DELETE FROM public.whatsapp_account_assignments
     WHERE account_id = $1 AND user_id = $2`,
    [accountId, userId]
  );

  for (const configId of whatsappConfigIds) {
    await client.query(
      `INSERT INTO public.whatsapp_account_assignments (account_id, whatsapp_config_id, user_id)
       SELECT $1, wc.id, $3
       FROM public.whatsapp_config wc
       WHERE wc.id = $2 AND wc.account_id = $1
       ON CONFLICT DO NOTHING`,
      [accountId, configId, userId]
    );
  }
}

export async function upsertWorkspaceEmployee(params: {
  accountId: string;
  actorUserId: string;
  employeeId?: string;
  userId?: string | null;
  fullName: string;
  email?: string | null;
  phone?: string | null;
  role: 'admin' | 'manager' | 'employee';
  accessMode: AccessMode;
  permissions?: Partial<Record<string, boolean>>;
  assignedWhatsappConfigIds?: string[];
  department?: string | null;
  branch?: string | null;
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

      let savedRow: EmployeeRow;
      if (params.employeeId) {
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
               updated_at = now()
           WHERE id = $1 AND account_id = $2
           RETURNING id, account_id, user_id, full_name, email, phone, role, access_mode,
                     permissions, assigned_whatsapp_config_ids, department, branch, managed_employee_ids,
                     is_active, notes, created_at::text, updated_at::text`,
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
          ]
        );
        if (res.rows.length === 0) {
          throw new Error('Employee not found');
        }
        savedRow = res.rows[0];
      } else {
        const res = await client.query<EmployeeRow>(
          `INSERT INTO public.workspace_employees (
             account_id, user_id, full_name, email, phone, role, access_mode,
             permissions, assigned_whatsapp_config_ids, is_active, notes,
             department, branch, managed_employee_ids
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::uuid[], $10, $11, $12, $13, $14::uuid[])
           RETURNING id, account_id, user_id, full_name, email, phone, role, access_mode,
                     permissions, assigned_whatsapp_config_ids, department, branch, managed_employee_ids,
                     is_active, notes, created_at::text, updated_at::text`,
          [
            params.accountId,
            params.userId ?? null,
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
        }
        if (savedRow.access_mode === 'whatsapp_only' || !savedRow.is_active) {
          // Immediately revoke active dashboard sessions when switching to WhatsApp Only or deactivating
          await client.query(
            `DELETE FROM public.user_sessions WHERE user_id = $1`,
            [savedRow.user_id]
          ).catch(() => {});
        }
        await syncEmployeeWhatsappAssignments({
          accountId: params.accountId,
          userId: savedRow.user_id,
          whatsappConfigIds: configIds,
          client,
        });
      }

      return mapEmployeeRow(savedRow);
    }
  );
}
