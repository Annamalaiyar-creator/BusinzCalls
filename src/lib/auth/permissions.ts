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
  'ai.view_drafts',
  'ai.edit_send_drafts',
  'ai.control_assigned_number',
  'ai.manage_global',
  'leads.view_assigned',
  'leads.manage_all',
  'integrations.manage',
  'credentials.view',
  'billing.manage',
  'members.manage',
  'monitoring.view',
] as const;

export type PermissionKey = (typeof PERMISSION_KEYS)[number];

export type PermissionMap = Record<PermissionKey, boolean>;

export type EmployeeNavSection = 'my_inbox' | 'my_leads' | 'my_ai' | 'profile';

const ALL_FALSE: PermissionMap = {
  'inbox.view_assigned': false,
  'inbox.view_all': false,
  'inbox.reply': false,
  'inbox.takeover': false,
  'ai.view_drafts': false,
  'ai.edit_send_drafts': false,
  'ai.control_assigned_number': false,
  'ai.manage_global': false,
  'leads.view_assigned': false,
  'leads.manage_all': false,
  'integrations.manage': false,
  'credentials.view': false,
  'billing.manage': false,
  'members.manage': false,
  'monitoring.view': false,
};

const ALL_TRUE: PermissionMap = {
  'inbox.view_assigned': true,
  'inbox.view_all': true,
  'inbox.reply': true,
  'inbox.takeover': true,
  'ai.view_drafts': true,
  'ai.edit_send_drafts': true,
  'ai.control_assigned_number': true,
  'ai.manage_global': true,
  'leads.view_assigned': true,
  'leads.manage_all': true,
  'integrations.manage': true,
  'credentials.view': true,
  'billing.manage': true,
  'members.manage': true,
  'monitoring.view': true,
};

const LIMITED_EMPLOYEE_DEFAULTS: PermissionMap = {
  ...ALL_FALSE,
  'inbox.view_assigned': true,
  'inbox.reply': true,
  'inbox.takeover': true,
  'ai.view_drafts': true,
  'ai.edit_send_drafts': true,
  'leads.view_assigned': true,
};

const MANAGER_DEFAULTS: PermissionMap = {
  ...LIMITED_EMPLOYEE_DEFAULTS,
  'inbox.view_all': false,
  'ai.control_assigned_number': true,
  'leads.manage_all': false,
  'monitoring.view': true,
};

const EMPLOYEE_CUSTOMIZABLE_KEYS: ReadonlySet<PermissionKey> = new Set([
  'inbox.view_assigned',
  'inbox.view_all',
  'inbox.reply',
  'inbox.takeover',
  'ai.view_drafts',
  'ai.edit_send_drafts',
  'ai.control_assigned_number',
  'leads.view_assigned',
  'leads.manage_all',
  'monitoring.view',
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
  'ai.manage_global': {
    label: 'Global AI Settings',
    description: 'Edit company-wide AI agents, models, and knowledge base.',
    sensitive: true,
  },
  'leads.view_assigned': {
    label: 'My Leads (Assigned)',
    description: 'View leads & enquiries from assigned WhatsApp accounts.',
  },
  'leads.manage_all': {
    label: 'Manage All Leads',
    description: 'View and manage all workspace CRM leads.',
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
};
