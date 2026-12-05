export type CrmToolKey =
  | 'search_customer'
  | 'check_product'
  | 'check_stock'
  | 'check_selling_price'
  | 'retrieve_quotation'
  | 'retrieve_invoice_status'
  | 'create_lead'
  | 'assign_lead'
  | 'request_quotation_creation';

export interface CrmToolDefinition {
  key: CrmToolKey;
  label: string;
  description: string;
  access: 'read' | 'write';
  requiresHumanApproval: boolean;
  connectorReady: boolean;
}

export const CRM_TOOL_DEFINITIONS: CrmToolDefinition[] = [
  {
    key: 'search_customer',
    label: 'Search Customer',
    description: 'Look up existing customer profile and contact history in the connected CRM.',
    access: 'read',
    requiresHumanApproval: false,
    connectorReady: false,
  },
  {
    key: 'check_product',
    label: 'Check Product',
    description: 'Verify product specifications and SKU details from the connected catalog.',
    access: 'read',
    requiresHumanApproval: false,
    connectorReady: false,
  },
  {
    key: 'check_stock',
    label: 'Check Stock Availability',
    description: 'Read live inventory / stock counts (never fabricated).',
    access: 'read',
    requiresHumanApproval: false,
    connectorReady: false,
  },
  {
    key: 'check_selling_price',
    label: 'Check Selling Price',
    description: 'Retrieve official selling price without overriding pricing rules.',
    access: 'read',
    requiresHumanApproval: false,
    connectorReady: false,
  },
  {
    key: 'retrieve_quotation',
    label: 'Retrieve Quotation',
    description: 'Fetch an existing customer quotation status and reference.',
    access: 'read',
    requiresHumanApproval: false,
    connectorReady: false,
  },
  {
    key: 'retrieve_invoice_status',
    label: 'Retrieve Invoice Status',
    description: 'Check official payment / invoice status from the CRM.',
    access: 'read',
    requiresHumanApproval: false,
    connectorReady: false,
  },
  {
    key: 'create_lead',
    label: 'Create Lead',
    description: 'Create a new lead record when a real CRM connector is authorized.',
    access: 'write',
    requiresHumanApproval: true,
    connectorReady: false,
  },
  {
    key: 'assign_lead',
    label: 'Assign Lead',
    description: 'Assign a lead to a sales employee (requires authorized CRM connector).',
    access: 'write',
    requiresHumanApproval: true,
    connectorReady: false,
  },
  {
    key: 'request_quotation_creation',
    label: 'Request Quotation Creation',
    description: 'Queue a quotation draft for human approval (never auto-commits financial overrides).',
    access: 'write',
    requiresHumanApproval: true,
    connectorReady: false,
  },
];

export interface PermittedCrmToolStatus extends CrmToolDefinition {
  agentEnabled: boolean;
  executable: boolean;
  disabledReason: string | null;
}

export function evaluatePermittedCrmTools(
  agentToolFlags: Record<string, boolean> | null | undefined,
  hasActiveCrmConnector = false
): PermittedCrmToolStatus[] {
  const flags = agentToolFlags ?? {};
  return CRM_TOOL_DEFINITIONS.map((def) => {
    const agentEnabled = flags[def.key] === true;
    const isWriteBlocked = def.access === 'write' && !hasActiveCrmConnector;
    const executable = agentEnabled && hasActiveCrmConnector && !isWriteBlocked;
    let disabledReason: string | null = null;
    if (!agentEnabled) {
      disabledReason = 'Disabled on this AI agent';
    } else if (!hasActiveCrmConnector) {
      disabledReason =
        def.access === 'write'
          ? 'Write operations disabled until real CRM connector is configured and authorized'
          : 'No active CRM connector configured (simulated/fake CRM responses disabled)';
    }
    return {
      ...def,
      agentEnabled,
      executable,
      disabledReason,
    };
  });
}
