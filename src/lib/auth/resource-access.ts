import type { PoolClient } from 'pg';
import { query } from '@/lib/db/pool';
import { ConnectionAccessError, isAdminRole } from '@/lib/whatsapp/connections';
import type { AccountRole } from './roles';
import type { PermissionMap } from './permissions';

async function runQuery<T extends Record<string, unknown>>(
  client: PoolClient | undefined,
  sql: string,
  values: unknown[]
) {
  return client ? client.query<T>(sql, values) : query<T>(sql, values);
}

/**
 * Resolves the set of `whatsapp_config.id` values a caller is permitted to access.
 * Returns `null` when the caller has unrestricted workspace-wide access
 * (Owner, Admin, or explicitly granted `inbox.view_all`).
 */
export async function resolveScopedWhatsappIds(params: {
  accountId: string;
  userId: string;
  role: AccountRole | string;
  permissions?: Partial<PermissionMap>;
  client?: PoolClient;
}): Promise<string[] | null> {
  const { accountId, userId, role, permissions, client } = params;
  if (isAdminRole(role) || permissions?.['inbox.view_all']) {
    return null;
  }

  const assignedRes = await runQuery<{ id: string }>(
    client,
    `SELECT whatsapp_config_id::text AS id
     FROM public.whatsapp_account_assignments
     WHERE account_id = $1 AND user_id = $2`,
    [accountId, userId]
  ).catch(() => ({ rows: [] as Array<{ id: string }> }));

  const ids = new Set<string>(assignedRes.rows.map((r) => r.id));

  // Include employee's own active team WhatsApp accounts
  const selfEmpRes = await runQuery<{
    id: string;
    team_id: string | null;
    assigned_whatsapp_config_ids: string[] | null;
    managed_employee_ids: string[] | null;
    department: string | null;
    branch: string | null;
  }>(
    client,
    `SELECT id, team_id::text, assigned_whatsapp_config_ids, managed_employee_ids, department, branch
     FROM public.workspace_employees
     WHERE account_id = $1 AND user_id = $2
     LIMIT 1`,
    [accountId, userId]
  ).catch(() => ({ rows: [] as Array<{
    id: string;
    team_id: string | null;
    assigned_whatsapp_config_ids: string[] | null;
    managed_employee_ids: string[] | null;
    department: string | null;
    branch: string | null;
  }> }));

  const selfEmp = selfEmpRes.rows[0];
  if (selfEmp) {
    for (const cid of selfEmp.assigned_whatsapp_config_ids ?? []) ids.add(cid);
    if (selfEmp.team_id) {
      const teamWaRes = await runQuery<{ id: string }>(
        client,
        `SELECT twa.whatsapp_config_id::text AS id
         FROM public.team_whatsapp_accounts twa
         JOIN public.workspace_teams t ON t.id = twa.team_id
         WHERE twa.account_id = $1 AND twa.team_id = $2 AND t.is_archived = false`,
        [accountId, selfEmp.team_id]
      ).catch(() => ({ rows: [] as Array<{ id: string }> }));
      for (const r of teamWaRes.rows) ids.add(r.id);
    }
  }

  if (role === 'manager' && selfEmp) {
    // Teams managed by this manager
    const mgrTeamsRes = await runQuery<{ id: string }>(
      client,
      `SELECT twa.whatsapp_config_id::text AS id
       FROM public.team_whatsapp_accounts twa
       JOIN public.workspace_teams t ON t.id = twa.team_id
       WHERE t.account_id = $1 AND t.manager_employee_id = $2 AND t.is_archived = false`,
      [accountId, selfEmp.id]
    ).catch(() => ({ rows: [] as Array<{ id: string }> }));
    for (const r of mgrTeamsRes.rows) ids.add(r.id);

    // Direct reports via reporting_manager_id or managed_employee_ids
    const subRes = await runQuery<{ assigned_whatsapp_config_ids: string[] | null }>(
      client,
      `SELECT assigned_whatsapp_config_ids
       FROM public.workspace_employees
       WHERE account_id = $1
         AND (
           reporting_manager_id = $2
           OR ($3::uuid[] IS NOT NULL AND id = ANY($3::uuid[]))
         )`,
      [accountId, selfEmp.id, selfEmp.managed_employee_ids ?? null]
    ).catch(() => ({ rows: [] as Array<{ assigned_whatsapp_config_ids: string[] | null }> }));
    for (const r of subRes.rows) {
      for (const cid of r.assigned_whatsapp_config_ids ?? []) ids.add(cid);
    }

    if (selfEmp.department || selfEmp.branch) {
      const deptBranchRes = await runQuery<{ id: string }>(
        client,
        `SELECT id::text AS id
         FROM public.whatsapp_config
         WHERE account_id = $1
           AND (
             ($2::text IS NOT NULL AND department = $2)
             OR ($3::text IS NOT NULL AND branch = $3)
           )`,
        [accountId, selfEmp.department ?? null, selfEmp.branch ?? null]
      ).catch(() => ({ rows: [] as Array<{ id: string }> }));
      for (const r of deptBranchRes.rows) ids.add(r.id);
    }
  }

  return Array.from(ids);
}

export async function assertUserCanAccessConversation(params: {
  accountId: string;
  userId: string;
  role: AccountRole | string;
  permissions?: Partial<PermissionMap>;
  conversationId: string;
  client?: PoolClient;
}): Promise<{ whatsappConfigId: string | null }> {
  const { accountId, userId, role, permissions, conversationId, client } = params;

  const convRes = await runQuery<{
    id: string;
    whatsapp_config_id: string | null;
    assigned_agent_id: string | null;
  }>(
    client,
    `SELECT id, whatsapp_config_id::text AS whatsapp_config_id, assigned_agent_id::text AS assigned_agent_id
     FROM public.conversations
     WHERE id = $1 AND account_id = $2
     LIMIT 1`,
    [conversationId, accountId]
  );

  if (convRes.rows.length === 0) {
    throw new ConnectionAccessError('CONVERSATION_NOT_FOUND', 'Conversation not found', 404);
  }

  const conv = convRes.rows[0];
  const allowedIds = await resolveScopedWhatsappIds({
    accountId,
    userId,
    role,
    permissions,
    client,
  });

  if (allowedIds === null) {
    return { whatsappConfigId: conv.whatsapp_config_id };
  }

  if (
    conv.assigned_agent_id === userId ||
    (conv.whatsapp_config_id && allowedIds.includes(conv.whatsapp_config_id))
  ) {
    return { whatsappConfigId: conv.whatsapp_config_id };
  }

  throw new ConnectionAccessError(
    'CONVERSATION_FORBIDDEN',
    'You do not have access to this conversation',
    403
  );
}

export async function assertUserCanAccessContact(params: {
  accountId: string;
  userId: string;
  role: AccountRole | string;
  permissions?: Partial<PermissionMap>;
  contactId: string;
  client?: PoolClient;
}): Promise<void> {
  const { accountId, userId, role, permissions, contactId, client } = params;

  const allowedIds = await resolveScopedWhatsappIds({
    accountId,
    userId,
    role,
    permissions,
    client,
  });

  if (allowedIds === null) return;

  const contactRes = await runQuery<{
    id: string;
    primary_whatsapp_config_id: string | null;
  }>(
    client,
    `SELECT id, primary_whatsapp_config_id::text AS primary_whatsapp_config_id
     FROM public.contacts
     WHERE id = $1 AND account_id = $2
     LIMIT 1`,
    [contactId, accountId]
  );

  if (contactRes.rows.length === 0) {
    throw new ConnectionAccessError('CONTACT_NOT_FOUND', 'Contact not found', 404);
  }

  const primaryWaId = contactRes.rows[0].primary_whatsapp_config_id;
  if (primaryWaId && allowedIds.includes(primaryWaId)) {
    return;
  }

  const convCheck = await runQuery<{ id: string }>(
    client,
    `SELECT id FROM public.conversations
     WHERE account_id = $1 AND contact_id = $2
       AND (assigned_agent_id = $3 OR whatsapp_config_id = ANY($4::uuid[]))
     LIMIT 1`,
    [accountId, contactId, userId, allowedIds]
  );

  if (convCheck.rows.length > 0) {
    return;
  }

  throw new ConnectionAccessError(
    'CONTACT_FORBIDDEN',
    'You do not have access to this contact',
    403
  );
}

/**
 * Enforces both conversation visibility and reply capability (blocks 'read_only'
 * WhatsApp account assignments from sending outbound replies).
 */
export async function assertUserCanReplyOnConversation(params: {
  accountId: string;
  userId: string;
  role: AccountRole | string;
  permissions?: Partial<PermissionMap>;
  conversationId: string;
  client?: PoolClient;
}): Promise<{ whatsappConfigId: string | null }> {
  const { whatsappConfigId } = await assertUserCanAccessConversation(params);
  if (isAdminRole(params.role)) {
    return { whatsappConfigId };
  }
  if (params.permissions && params.permissions['inbox.reply'] === false) {
    throw new ConnectionAccessError(
      'REPLY_FORBIDDEN',
      'Missing permission to send replies',
      403
    );
  }
  if (!whatsappConfigId) {
    return { whatsappConfigId };
  }

  const directRes = await runQuery<{ access_level: string }>(
    params.client,
    `SELECT access_level FROM public.whatsapp_account_assignments
     WHERE account_id = $1 AND user_id = $2 AND whatsapp_config_id = $3
     LIMIT 1`,
    [params.accountId, params.userId, whatsappConfigId]
  ).catch(() => ({ rows: [] as Array<{ access_level: string }> }));

  if (directRes.rows[0]) {
    if (directRes.rows[0].access_level === 'read_only') {
      throw new ConnectionAccessError(
        'READ_ONLY_WHATSAPP_ACCESS',
        'You only have read-only access on this WhatsApp account.',
        403
      );
    }
    return { whatsappConfigId };
  }

  const teamLevelRes = await runQuery<{ access_level: string }>(
    params.client,
    `SELECT twa.access_level
     FROM public.team_whatsapp_accounts twa
     JOIN public.workspace_employees e ON e.team_id = twa.team_id
     WHERE twa.account_id = $1 AND e.user_id = $2 AND twa.whatsapp_config_id = $3`,
    [params.accountId, params.userId, whatsappConfigId]
  ).catch(() => ({ rows: [] as Array<{ access_level: string }> }));

  if (
    teamLevelRes.rows.length > 0 &&
    teamLevelRes.rows.every((r) => r.access_level === 'read_only')
  ) {
    throw new ConnectionAccessError(
      'READ_ONLY_WHATSAPP_ACCESS',
      'You only have read-only access on this WhatsApp account.',
      403
    );
  }

  return { whatsappConfigId };
}
