import type { AccountRole } from './roles';

export type AccessMode =
  | 'whatsapp_only'
  | 'limited_access'
  | 'custom_access'
  | 'full_access';

export const ACCESS_MODES: readonly AccessMode[] = [
  'whatsapp_only',
  'limited_access',
  'custom_access',
  'full_access',
] as const;

export const PERMISSION_KEYS = [
  'inbox.view_assigned',
  'inbox.view_all',
  'inbox.reply',
  'inbox.takeover',
  'inbox.reassign',
  'contacts.view',
  'contacts.edit',
  'leads.view_assigned',
  'leads.create',
  'leads.assign',
  'leads.manage_all',
  'quotations.view',
  'quotations.create',
  'ai.view_drafts',
  'ai.edit_send_drafts',
  'ai.control_assigned_number',
  'ai.manage_agents',
  'ai.manage_knowledge',
  'ai.manage_global',
  'whatsapp.manage_assigned',
  'broadcasts.manage',
  'data.export',
  'integrations.manage',
  'credentials.view',
  'billing.manage',
  'members.manage',
  'monitoring.view',
  'analytics.view_team',
  'analytics.view_own',
] as const;

export type PermissionKey = (typeof PERMISSION_KEYS)[number];

export type PermissionMap = Record<PermissionKey, boolean>;

export type EmployeeNavSection = 'my_inbox' | 'my_leads' | 'my_ai' | 'profile';

const ALL_FALSE: PermissionMap = {
  'inbox.view_assigned': false,
  'inbox.view_all': false,
  'inbox.reply': false,
  'inbox.takeover': false,
  'inbox.reassign': false,
  'contacts.view': false,
  'contacts.edit': false,
  'leads.view_assigned': false,
  'leads.create': false,
  'leads.assign': false,
  'leads.manage_all': false,
  'quotations.view': false,
  'quotations.create': false,
  'ai.view_drafts': false,
  'ai.edit_send_drafts': false,
  'ai.control_assigned_number': false,
  'ai.manage_agents': false,
  'ai.manage_knowledge': false,
  'ai.manage_global': false,
  'whatsapp.manage_assigned': false,
  'broadcasts.manage': false,
  'data.export': false,
  'integrations.manage': false,
  'credentials.view': false,
  'billing.manage': false,
  'members.manage': false,
  'monitoring.view': false,
  'analytics.view_team': false,
  'analytics.view_own': false,
};

const ALL_TRUE: PermissionMap = {
  'inbox.view_assigned': true,
  'inbox.view_all': true,
  'inbox.reply': true,
  'inbox.takeover': true,
  'inbox.reassign': true,
  'contacts.view': true,
  'contacts.edit': true,
  'leads.view_assigned': true,
  'leads.create': true,
  'leads.assign': true,
  'leads.manage_all': true,
  'quotations.view': true,
  'quotations.create': true,
  'ai.view_drafts': true,
  'ai.edit_send_drafts': true,
  'ai.control_assigned_number': true,
  'ai.manage_agents': true,
  'ai.manage_knowledge': true,
  'ai.manage_global': true,
  'whatsapp.manage_assigned': true,
  'broadcasts.manage': true,
  'data.export': true,
  'integrations.manage': true,
  'credentials.view': true,
  'billing.manage': true,
  'members.manage': true,
  'monitoring.view': true,
  'analytics.view_team': true,
  'analytics.view_own': true,
};

const LIMITED_EMPLOYEE_DEFAULTS: PermissionMap = {
  ...ALL_FALSE,
  'inbox.view_assigned': true,
  'inbox.reply': true,
  'inbox.takeover': true,
  'contacts.view': true,
  'ai.view_drafts': true,
  'ai.edit_send_drafts': true,
  'leads.view_assigned': true,
  'quotations.view': true,
  'analytics.view_own': true,
};

const MANAGER_DEFAULTS: PermissionMap = {
  ...LIMITED_EMPLOYEE_DEFAULTS,
  'inbox.view_all': false,
  'inbox.reassign': true,
  'contacts.edit': true,
  'leads.create': true,
  'leads.assign': true,
  'quotations.create': true,
  'ai.control_assigned_number': true,
  'leads.manage_all': false,
  'monitoring.view': true,
  'analytics.view_team': true,
};

const EMPLOYEE_CUSTOMIZABLE_KEYS: ReadonlySet<PermissionKey> = new Set([
  'inbox.view_assigned',
  'inbox.view_all',
  'inbox.reply',
  'inbox.takeover',
  'inbox.reassign',
  'contacts.view',
  'contacts.edit',
  'leads.view_assigned',
  'leads.create',
  'leads.assign',
  'leads.manage_all',
  'quotations.view',
  'quotations.create',
  'ai.view_drafts',
  'ai.edit_send_drafts',
  'ai.control_assigned_number',
  'ai.manage_agents',
  'ai.manage_knowledge',
  'whatsapp.manage_assigned',
  'broadcasts.manage',
  'data.export',
  'monitoring.view',
  'analytics.view_team',
  'analytics.view_own',
]);

export function isAccessMode(value: unknown): value is AccessMode {
  return (
    typeof value === 'string' &&
    (ACCESS_MODES as readonly string[]).includes(value)
  );
}

export function resolveEffectivePermissions(params: {
  role: AccountRole;
  accessMode?: AccessMode | string | null;
  customPermissions?: Partial<Record<string, unknown>> | null;
}): PermissionMap {
  const { role, accessMode, customPermissions } = params;

  if (accessMode === 'whatsapp_only') {
    return { ...ALL_FALSE };
  }

  if (role === 'owner') {
    return { ...ALL_TRUE };
  }

  if (role === 'admin') {
    const base: PermissionMap = {
      ...ALL_TRUE,
      'billing.manage': false,
    };
    if (accessMode === 'custom_access' && customPermissions) {
      for (const key of PERMISSION_KEYS) {
        if (key === 'billing.manage') continue;
        if (typeof customPermissions[key] === 'boolean') {
          base[key] = customPermissions[key] as boolean;
        }
      }
    }
    return base;
  }

  if (role === 'manager') {
    const base: PermissionMap = { ...MANAGER_DEFAULTS };
    if (accessMode === 'custom_access' && customPermissions) {
      for (const key of PERMISSION_KEYS) {
        if (
          key === 'billing.manage' ||
          key === 'credentials.view' ||
          key === 'integrations.manage'
        ) {
          continue;
        }
        if (typeof customPermissions[key] === 'boolean') {
          base[key] = customPermissions[key] as boolean;
        }
      }
    }
    return base;
  }

  if (role === 'viewer') {
    return {
      ...ALL_FALSE,
      'inbox.view_assigned': true,
      'leads.view_assigned': true,
    };
  }

  // 'employee' or 'agent'
  const base: PermissionMap = { ...LIMITED_EMPLOYEE_DEFAULTS };
  if (accessMode === 'custom_access' && customPermissions) {
    for (const key of EMPLOYEE_CUSTOMIZABLE_KEYS) {
      if (typeof customPermissions[key] === 'boolean') {
        base[key] = customPermissions[key] as boolean;
      }
    }
  }
  return base;
}

export function hasPermission(
  permissions: PermissionMap,
  key: PermissionKey
): boolean {
  return Boolean(permissions[key]);
}

export function isRestrictedEmployeeView(params: {
  role: AccountRole;
  accessMode?: AccessMode | string | null;
}): boolean {
  if (params.role === 'owner' || params.role === 'admin' || params.role === 'manager') {
    return false;
  }
  return (
    params.accessMode === 'limited_access' ||
    params.accessMode === 'custom_access' ||
    params.role === 'employee' ||
    params.role === 'agent' ||
    params.role === 'viewer'
  );
}

export function getRestrictedEmployeeSections(
  permissions: PermissionMap
): EmployeeNavSection[] {
  const sections: EmployeeNavSection[] = [];
  if (permissions['inbox.view_assigned'] || permissions['inbox.view_all']) {
    sections.push('my_inbox');
  }
  if (permissions['leads.view_assigned'] || permissions['leads.manage_all']) {
    sections.push('my_leads');
  }
  if (
    permissions['ai.view_drafts'] ||
    permissions['ai.edit_send_drafts'] ||
    permissions['ai.control_assigned_number']
  ) {
    sections.push('my_ai');
  }
  sections.push('profile');
  return sections;
}

export const PERMISSION_LABELS: Record<
  PermissionKey,
  { label: string; description: string; sensitive?: boolean }
> = {
  'inbox.view_assigned': {
    label: 'My Inbox (Assigned)',
    description: 'View conversations on assigned WhatsApp numbers.',
  },
  'inbox.view_all': {
    label: 'All Workspace Conversations',
    description: 'View conversations across all company WhatsApp numbers.',
  },
  'inbox.reply': {
    label: 'Send Replies',
    description: 'Send WhatsApp messages in accessible conversations.',
  },
  'inbox.takeover': {
    label: 'Human Takeover & AI Pause',
    description: 'Take over conversations, pause AI, and resume AI.',
  },
  'inbox.reassign': {
    label: 'Reassign Conversations',
    description: 'Reassign conversations to permitted team members.',
  },
  'contacts.view': {
    label: 'View Contacts',
    description: 'View permitted customer contact records.',
  },
  'contacts.edit': {
    label: 'Edit Contacts',
    description: 'Create and update permitted contact details and tags.',
  },
  'ai.view_drafts': {
    label: 'View AI Drafts',
    description: 'View AI-generated draft replies in My AI and Inbox.',
  },
  'ai.edit_send_drafts': {
    label: 'Edit & Send AI Drafts',
    description: 'Edit and send AI-suggested replies to customers.',
  },
  'ai.control_assigned_number': {
    label: 'Toggle Assigned Number AI',
    description: 'Temporarily disable or enable AI for assigned WhatsApp numbers.',
  },
  'ai.manage_agents': {
    label: 'Manage AI Agents',
    description: 'Create and configure workspace AI agents.',
  },
  'ai.manage_knowledge': {
    label: 'Manage Knowledge Base',
    description: 'Upload and reindex AI knowledge base documents.',
  },
  'ai.manage_global': {
    label: 'Global AI Settings',
    description: 'Edit company-wide AI agents, models, and knowledge base.',
    sensitive: true,
  },
  'leads.view_assigned': {
    label: 'My Leads (Assigned)',
    description: 'View leads & enquiries from assigned WhatsApp accounts.',
  },
  'leads.create': {
    label: 'Create Leads',
    description: 'Create CRM leads from permitted conversations.',
  },
  'leads.assign': {
    label: 'Assign Leads',
    description: 'Assign leads to employees within permitted scope.',
  },
  'leads.manage_all': {
    label: 'Manage All Leads',
    description: 'View and manage all workspace CRM leads.',
  },
  'quotations.view': {
    label: 'View Quotations',
    description: 'View CRM quotations linked to permitted conversations.',
  },
  'quotations.create': {
    label: 'Create Quotations',
    description: 'Request or create CRM quotations for permitted conversations.',
  },
  'whatsapp.manage_assigned': {
    label: 'Manage Permitted WhatsApp Accounts',
    description: 'Manage settings for explicitly assigned WhatsApp numbers.',
  },
  'broadcasts.manage': {
    label: 'Manage Broadcasts',
    description: 'Create and send WhatsApp broadcast campaigns.',
  },
  'data.export': {
    label: 'Export Data',
    description: 'Export authorized contacts and conversation reports.',
  },
  'integrations.manage': {
    label: 'Company Integrations',
    description: 'Configure CRM, ERP, and webhook integrations.',
    sensitive: true,
  },
  'credentials.view': {
    label: 'Provider Credentials & API Keys',
    description: 'Access Meta tokens, provider secrets, and API keys.',
    sensitive: true,
  },
  'billing.manage': {
    label: 'Billing & Plan',
    description: 'Manage workspace billing and subscription.',
    sensitive: true,
  },
  'members.manage': {
    label: 'Team & Permissions',
    description: 'Add employees, configure access modes, and assign numbers.',
    sensitive: true,
  },
  'monitoring.view': {
    label: 'Owner & Manager Monitoring',
    description: 'View employee AI status, takeover history, and live metrics.',
  },
  'analytics.view_team': {
    label: 'View Team Analytics',
    description: 'View performance metrics for assigned team.',
  },
  'analytics.view_own': {
    label: 'View Own Analytics',
    description: 'View personal activity and response metrics.',
  },
};

const ROLE_RANK: Record<string, number> = {
  viewer: 1,
  agent: 2,
  employee: 2,
  manager: 3,
  admin: 4,
  owner: 5,
};

/**
 * Prevents privilege escalation: callers cannot assign a role >= their own
 * (except owner) or grant permissions they do not themselves hold.
 */
export function assertCanGrantRoleAndPermissions(params: {
  actorRole: AccountRole;
  actorPermissions: PermissionMap;
  targetRole: AccountRole | string;
  targetPermissions?: Partial<Record<string, unknown>> | null;
}): void {
  const actorRank = ROLE_RANK[params.actorRole] ?? 0;
  const targetRank = ROLE_RANK[params.targetRole] ?? 0;

  if (params.actorRole !== 'owner' && targetRank >= actorRank) {
    throw new Error(`Cannot assign role "${params.targetRole}" equal to or higher than your own.`);
  }

  if (params.targetPermissions && params.actorRole !== 'owner') {
    for (const [key, val] of Object.entries(params.targetPermissions)) {
      if (val === true && !params.actorPermissions[key as PermissionKey]) {
        throw new Error(`Cannot grant permission "${key}" that you do not hold.`);
      }
    }
  }
}
