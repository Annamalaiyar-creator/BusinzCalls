export type ConnectionMethod = 'rest_api' | 'mcp_server' | 'webhook' | 'preset';

export type AppType =
  | 'crm'
  | 'erp'
  | 'inventory'
  | 'accounting'
  | 'support'
  | 'custom';

export interface ConnectorCatalogEntry {
  provider: string;
  name: string;
  appType: AppType;
  connectionMethods: ConnectionMethod[];
  verified: boolean;
  statusNote: string;
  defaultAuthType:
    | 'none'
    | 'api_key'
    | 'bearer'
    | 'basic'
    | 'oauth2'
    | 'custom_header';
  /** Reference tool templates for configurable connectors (no invented live endpoints). */
  referenceTools?: Array<{
    name: string;
    description: string;
    httpMethod: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    endpointPath: string;
    requiredFields: string[];
    riskLevel: 'read_only' | 'low_risk_write' | 'approval_required';
  }>;
}

export const CONNECTOR_CATALOG: ConnectorCatalogEntry[] = [
  {
    provider: 'businz_crm',
    name: 'Businz CRM (Reference Connector)',
    appType: 'crm',
    connectionMethods: ['preset', 'rest_api', 'mcp_server'],
    verified: false,
    statusNote:
      'Configurable reference connector. Unverified until Businz CRM API/MCP base URL, credentials, and endpoint paths are supplied and tested.',
    defaultAuthType: 'bearer',
    referenceTools: [
      {
        name: 'search_customer',
        description: 'Search customer by phone, email, or name in Businz CRM.',
        httpMethod: 'GET',
        endpointPath: '',
        requiredFields: ['query'],
        riskLevel: 'read_only',
      },
      {
        name: 'search_product',
        description: 'Search product catalog details and SKU.',
        httpMethod: 'GET',
        endpointPath: '',
        requiredFields: ['query'],
        riskLevel: 'read_only',
      },
      {
        name: 'check_stock',
        description: 'Check live inventory / stock availability.',
        httpMethod: 'GET',
        endpointPath: '',
        requiredFields: ['product_id'],
        riskLevel: 'read_only',
      },
      {
        name: 'get_selling_price',
        description: 'Retrieve official selling price for a product.',
        httpMethod: 'GET',
        endpointPath: '',
        requiredFields: ['product_id'],
        riskLevel: 'read_only',
      },
      {
        name: 'retrieve_quotation',
        description: 'Retrieve quotation status and summary.',
        httpMethod: 'GET',
        endpointPath: '',
        requiredFields: ['quotation_id'],
        riskLevel: 'read_only',
      },
      {
        name: 'retrieve_invoice_status',
        description: 'Retrieve authorized invoice and payment status.',
        httpMethod: 'GET',
        endpointPath: '',
        requiredFields: ['invoice_id'],
        riskLevel: 'read_only',
      },
      {
        name: 'create_lead',
        description: 'Create a new lead in Businz CRM (disabled by default until approved).',
        httpMethod: 'POST',
        endpointPath: '',
        requiredFields: ['name', 'phone'],
        riskLevel: 'approval_required',
      },
      {
        name: 'update_lead',
        description: 'Update an existing lead in Businz CRM (disabled by default until approved).',
        httpMethod: 'PATCH',
        endpointPath: '',
        requiredFields: ['lead_id'],
        riskLevel: 'approval_required',
      },
      {
        name: 'assign_lead',
        description: 'Assign a lead to an employee (disabled by default until approved).',
        httpMethod: 'POST',
        endpointPath: '',
        requiredFields: ['lead_id', 'assignee_id'],
        riskLevel: 'approval_required',
      },
      {
        name: 'request_quotation_creation',
        description: 'Submit a quotation draft request for human approval.',
        httpMethod: 'POST',
        endpointPath: '',
        requiredFields: ['customer_id', 'items'],
        riskLevel: 'approval_required',
      },
    ],
  },
  {
    provider: 'custom_rest',
    name: 'Custom REST API',
    appType: 'custom',
    connectionMethods: ['rest_api'],
    verified: true,
    statusNote: 'Universal REST API connector with configurable endpoints and field mapping.',
    defaultAuthType: 'bearer',
  },
  {
    provider: 'custom_mcp',
    name: 'Remote MCP Server',
    appType: 'custom',
    connectionMethods: ['mcp_server'],
    verified: true,
    statusNote: 'Remote Streamable HTTP MCP connector with explicit tool approval.',
    defaultAuthType: 'bearer',
  },
  {
    provider: 'webhook',
    name: 'Incoming / Outgoing Webhook',
    appType: 'custom',
    connectionMethods: ['webhook'],
    verified: true,
    statusNote: 'Signed webhook event integration.',
    defaultAuthType: 'custom_header',
  },
  {
    provider: 'zoho_crm',
    name: 'Zoho CRM',
    appType: 'crm',
    connectionMethods: ['rest_api', 'mcp_server'],
    verified: false,
    statusNote: 'Architecture ready; configure via REST API or remote MCP with Zoho OAuth/API credentials.',
    defaultAuthType: 'oauth2',
  },
  {
    provider: 'salesforce',
    name: 'Salesforce',
    appType: 'crm',
    connectionMethods: ['rest_api', 'mcp_server'],
    verified: false,
    statusNote: 'Architecture ready; configure via REST API or remote MCP with Salesforce OAuth2.',
    defaultAuthType: 'oauth2',
  },
  {
    provider: 'hubspot',
    name: 'HubSpot',
    appType: 'crm',
    connectionMethods: ['rest_api', 'mcp_server'],
    verified: false,
    statusNote: 'Architecture ready; configure via REST API or remote MCP with HubSpot token.',
    defaultAuthType: 'bearer',
  },
  {
    provider: 'erpnext',
    name: 'ERPNext',
    appType: 'erp',
    connectionMethods: ['rest_api', 'mcp_server'],
    verified: false,
    statusNote: 'Architecture ready; configure via REST API with ERPNext API key/secret.',
    defaultAuthType: 'custom_header',
  },
  {
    provider: 'odoo',
    name: 'Odoo',
    appType: 'erp',
    connectionMethods: ['rest_api', 'mcp_server'],
    verified: false,
    statusNote: 'Architecture ready; configure via REST API or remote MCP.',
    defaultAuthType: 'bearer',
  },
];

export function getConnectorMeta(provider: string): ConnectorCatalogEntry | undefined {
  return CONNECTOR_CATALOG.find((c) => c.provider === provider);
}
