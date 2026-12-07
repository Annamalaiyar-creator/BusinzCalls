'use client';

import { useCallback, useEffect, useState } from 'react';
import { WebhookAutomationPanel } from '@/components/integrations/webhook-automation-panel';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  CONNECTOR_CATALOG,
  type AppType,
  type ConnectionMethod,
} from '@/lib/integrations/registry';
import {
  WEBHOOK_EVENTS,
  WEBHOOK_EVENT_DESCRIPTIONS,
} from '@/lib/webhooks/events';
import {
  CheckCircle2,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Wrench,
} from 'lucide-react';
import { toast } from 'sonner';

type IntTab = 'connected' | 'add' | 'tools' | 'webhooks' | 'activity';

interface IntegrationRow {
  id: string;
  name: string;
  type: string;
  provider: string;
  status: string;
  base_url: string | null;
  auth_type: string;
  connection_method?: ConnectionMethod;
  app_type?: AppType;
  is_enabled?: boolean;
  timeout_ms?: number;
  custom_headers?: Record<string, string>;
  mcp_transport?: string | null;
  last_tested_at?: string | null;
  last_connected_at?: string | null;
  revoked_at?: string | null;
  tool_count?: number;
  assigned_agent_count?: number;
  last_test_result?: {
    ok: boolean;
    status?: number;
    error?: string;
    responseTime?: number;
  } | null;
}

interface IntegrationTool {
  id: string;
  integration_id: string;
  name: string;
  description: string;
  source_type: 'rest_api' | 'mcp';
  http_method: string;
  endpoint_path: string;
  required_fields: string[];
  response_mapping: Record<string, string>;
  risk_level: 'read_only' | 'low_risk_write' | 'approval_required' | 'prohibited';
  is_approved: boolean;
  is_enabled: boolean;
}

interface AiAgentSummary {
  id: string;
  name: string;
}

interface ApprovalRow {
  id: string;
  integration_name: string;
  tool_name: string;
  status: string;
  sanitized_input: Record<string, unknown>;
  created_at: string;
}

interface ExecutionRow {
  id: string;
  integration_name: string;
  tool_name: string;
  status: string;
  duration_ms: number | null;
  error_message: string | null;
  created_at: string;
}

export default function IntegrationsPage() {
  const { accountRole } = useAuth();
  const canEdit = accountRole ? canEditSettings(accountRole) : false;
  const isOwner = accountRole === 'owner';

  const [tab, setTab] = useState<IntTab>('connected');
  const [integrations, setIntegrations] = useState<IntegrationRow[]>([]);
  const [loading, setLoading] = useState(true);

  // Add Integration form
  const [method, setMethod] = useState<ConnectionMethod>('rest_api');
  const [provider, setProvider] = useState('custom_rest');
  const [appType, setAppType] = useState<AppType>('crm');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [authType, setAuthType] = useState('bearer');
  const [credValue, setCredValue] = useState('');
  const [credUser, setCredUser] = useState('');
  const [customHeaderName, setCustomHeaderName] = useState('');
  const [customHeaderVal, setCustomHeaderVal] = useState('');
  const [timeoutMs, setTimeoutMs] = useState(10000);
  const [mcpTransport, setMcpTransport] = useState('streamable_http');
  const [creating, setCreating] = useState(false);

  // Tools & Playground state
  const [selectedIntId, setSelectedIntId] = useState<string>('');
  const [tools, setTools] = useState<IntegrationTool[]>([]);
  const [agents, setAgents] = useState<AiAgentSummary[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [newToolName, setNewToolName] = useState('');
  const [newToolDesc, setNewToolDesc] = useState('');
  const [newToolMethod, setNewToolMethod] = useState<'GET' | 'POST' | 'PATCH'>('GET');
  const [newToolPath, setNewToolPath] = useState('/');
  const [newToolReq, setNewToolReq] = useState('');
  const [newToolMap, setNewToolMap] = useState('{}');
  const [newToolRisk, setNewToolRisk] = useState<'read_only' | 'low_risk_write' | 'approval_required'>('read_only');

  const [testToolId, setTestToolId] = useState('');
  const [testInputJson, setTestInputJson] = useState('{}');
  const [testingTool, setTestingTool] = useState(false);
  const [testOutput, setTestOutput] = useState<Record<string, unknown> | null>(null);
  const [assignAgentId, setAssignAgentId] = useState('');

  // Activity & Approvals
  const [approvals, setApprovals] = useState<ApprovalRow[]>([]);
  const [executions, setExecutions] = useState<ExecutionRow[]>([]);

  const loadIntegrations = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/integrations', { cache: 'no-store' });
      const data = await res.json();
      if (res.ok) {
        const list = (data.integrations ?? []) as IntegrationRow[];
        setIntegrations(list);
        if (list.length > 0 && !selectedIntId) {
          setSelectedIntId(list[0].id);
        }
      }
    } finally {
      setLoading(false);
    }
  }, [selectedIntId]);

  const loadTools = useCallback(async (intId: string) => {
    if (!intId) {
      setTools([]);
      return;
    }
    const res = await fetch(`/api/integrations/${intId}/tools`, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      const list = (data.tools ?? []) as IntegrationTool[];
      setTools(list);
      if (list.length > 0) setTestToolId(list[0].id);
    }
  }, []);

  const loadActivity = useCallback(async () => {
    if (!canEdit) return;
    const res = await fetch('/api/integrations/approvals', { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      setApprovals(data.approvals ?? []);
      setExecutions(data.executions ?? []);
    }
  }, [canEdit]);

  useEffect(() => {
    void loadIntegrations();
    fetch('/api/ai/agents', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.agents) {
          setAgents(d.agents);
          if (d.agents[0]?.id) setAssignAgentId(d.agents[0].id);
        }
      })
      .catch(() => {});
  }, [loadIntegrations]);

  useEffect(() => {
    if (selectedIntId) void loadTools(selectedIntId);
  }, [selectedIntId, loadTools]);

  useEffect(() => {
    if (tab === 'activity') void loadActivity();
  }, [tab, loadActivity]);

  const handleCreate = async () => {
    if (!name.trim()) {
      toast.error('Integration name is required');
      return;
    }
    let credentials: Record<string, unknown> | undefined;
    if (authType === 'bearer' || authType === 'oauth2') {
      credentials = credValue.trim() ? { token: credValue.trim() } : undefined;
    } else if (authType === 'api_key') {
      credentials = credValue.trim() ? { api_key: credValue.trim() } : undefined;
    } else if (authType === 'basic') {
      credentials =
        credUser.trim() && credValue.trim()
          ? { username: credUser.trim(), password: credValue.trim() }
          : undefined;
    } else if (authType === 'custom_header' && customHeaderName.trim()) {
      credentials = {
        headers: { [customHeaderName.trim()]: customHeaderVal.trim() },
      };
    }

    setCreating(true);
    try {
      const res = await fetch('/api/integrations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          provider,
          connection_method: method,
          app_type: appType,
          base_url: baseUrl.trim() || undefined,
          auth_type: authType,
          credentials,
          timeout_ms: timeoutMs,
          mcp_transport: method === 'mcp_server' ? mcpTransport : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error ?? 'Failed to add integration');
        return;
      }
      toast.success('Integration added');
      setName('');
      setBaseUrl('');
      setCredValue('');
      setCredUser('');
      setSelectedIntId(data.integration.id);
      await loadIntegrations();
      setTab('connected');
    } finally {
      setCreating(false);
    }
  };

  const handleTestConnection = async (id: string) => {
    const res = await fetch(`/api/integrations/${id}/test`, { method: 'POST' });
    const data = await res.json();
    if (data.ok) toast.success(`Connected (${data.responseTime}ms)`);
    else toast.error(data.error ?? 'Connection failed');
    await loadIntegrations();
  };

  const handleToggleEnabled = async (row: IntegrationRow) => {
    const res = await fetch(`/api/integrations/${row.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_enabled: !(row.is_enabled ?? true) }),
    });
    if (res.ok) {
      toast.success(row.is_enabled ? 'Integration disabled' : 'Integration enabled');
      await loadIntegrations();
    }
  };

  const handleRevoke = async (id: string) => {
    const res = await fetch(`/api/integrations/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revoke: true }),
    });
    if (res.ok) {
      toast.success('Credentials revoked and integration disconnected');
      await loadIntegrations();
    }
  };

  const handleDiscoverMcp = async () => {
    if (!selectedIntId) return;
    setDiscovering(true);
    try {
      const res = await fetch(`/api/integrations/${selectedIntId}/mcp/discover`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error ?? 'MCP discovery failed');
        return;
      }
      toast.success(`Discovered ${data.discoveredCount} MCP tools (unapproved by default)`);
      await loadTools(selectedIntId);
    } finally {
      setDiscovering(false);
    }
  };

  const handleAddTool = async () => {
    if (!selectedIntId || !newToolName.trim()) {
      toast.error('Select an integration and enter tool name');
      return;
    }
    let mapping: Record<string, string> = {};
    try {
      mapping = JSON.parse(newToolMap || '{}');
    } catch {
      toast.error('Response mapping must be valid JSON');
      return;
    }
    const res = await fetch(`/api/integrations/${selectedIntId}/tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: newToolName.trim(),
        description: newToolDesc.trim(),
        http_method: newToolMethod,
        endpoint_path: newToolPath.trim() || '/',
        required_fields: newToolReq
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        response_mapping: mapping,
        risk_level: newToolRisk,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      toast.error(data.error ?? 'Failed to add tool');
      return;
    }
    toast.success('Tool created');
    setNewToolName('');
    setNewToolDesc('');
    await loadTools(selectedIntId);
  };

  const handleApproveTool = async (tool: IntegrationTool) => {
    const res = await fetch(
      `/api/integrations/${tool.integration_id}/tools/${tool.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          is_approved: !tool.is_approved,
          is_enabled: !tool.is_approved,
        }),
      }
    );
    const data = await res.json();
    if (!res.ok) {
      toast.error(data.error ?? 'Update failed');
      return;
    }
    await loadTools(tool.integration_id);
  };

  const handleAssignToolToAgent = async (tool: IntegrationTool) => {
    if (!assignAgentId) return;
    const res = await fetch('/api/integrations/agent-permissions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent_id: assignAgentId,
        integration_id: tool.integration_id,
        tool_id: tool.id,
        is_enabled: true,
        allow_write: tool.risk_level !== 'read_only',
      }),
    });
    if (res.ok) toast.success(`Assigned ${tool.name} to selected AI agent`);
    else toast.error('Failed to assign tool');
  };

  const handleRunPlayground = async () => {
    if (!selectedIntId || !testToolId) return;
    let parsedInput: Record<string, unknown> = {};
    try {
      parsedInput = JSON.parse(testInputJson || '{}');
    } catch {
      toast.error('Sample parameters must be valid JSON');
      return;
    }
    setTestingTool(true);
    try {
      const res = await fetch(
        `/api/integrations/${selectedIntId}/tools/${testToolId}/test`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ input: parsedInput }),
        }
      );
      const data = await res.json();
      setTestOutput(data);
    } finally {
      setTestingTool(false);
    }
  };

  const handleDecision = async (approvalId: string, decision: 'approve' | 'reject') => {
    const res = await fetch('/api/integrations/approvals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approval_id: approvalId, decision }),
    });
    if (res.ok) {
      toast.success(`Request ${decision}d`);
      await loadActivity();
    } else {
      const d = await res.json().catch(() => ({}));
      toast.error(d.error ?? 'Failed');
    }
  };

  const selectedIntegration = integrations.find((i) => i.id === selectedIntId);

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="text-foreground text-2xl font-semibold tracking-tight">
          Integrations
        </h1>
        <p className="text-muted-foreground mt-1 text-sm">
          Connect external CRMs, ERPs, inventory systems, REST APIs, remote MCP servers, and
          webhooks.
        </p>
      </div>

      {/* Minimal Pill Tab Bar */}
      <div className="flex flex-wrap gap-2">
        {(
          [
            { key: 'connected', label: 'Connected Apps' },
            { key: 'add', label: 'Add Integration' },
            { key: 'tools', label: 'Tools & Playground' },
            { key: 'webhooks', label: 'Webhooks' },
            { key: 'activity', label: 'Activity & Approvals' },
          ] as const
        ).map((tItem) => (
          <button
            key={tItem.key}
            type="button"
            onClick={() => setTab(tItem.key)}
            className={`rounded-full border px-4 py-1.5 text-sm font-medium ${
              tab === tItem.key
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border bg-background text-foreground hover:bg-muted'
            }`}
          >
            {tItem.label}
          </button>
        ))}
      </div>

      {tab === 'connected' && (
        <div className="border-border bg-card overflow-x-auto rounded-xl border">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="text-muted-foreground h-5 w-5 animate-spin" />
            </div>
          ) : integrations.length === 0 ? (
            <div className="px-6 py-12 text-center">
              <p className="text-foreground text-sm font-medium">
                No connected applications yet
              </p>
              <p className="text-muted-foreground mt-1 text-xs">
                Connect Businz CRM, a REST API, a remote MCP server, or webhooks.
              </p>
              {canEdit && (
                <Button size="sm" className="mt-4" onClick={() => setTab('add')}>
                  <Plus className="mr-1.5 h-4 w-4" /> Add Integration
                </Button>
              )}
            </div>
          ) : (
            <table className="w-full text-left text-sm">
              <thead className="border-border bg-card-2/60 text-muted-foreground border-b text-xs">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Name</th>
                  <th className="px-4 py-2.5 font-medium">Type</th>
                  <th className="px-4 py-2.5 font-medium">Method</th>
                  <th className="px-4 py-2.5 font-medium">Status</th>
                  <th className="px-4 py-2.5 font-medium">Tools / Agents</th>
                  <th className="px-4 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-border divide-y">
                {integrations.map((row) => (
                  <tr key={row.id} className="hover:bg-muted/30">
                    <td className="px-4 py-3">
                      <p className="text-foreground font-medium">{row.name}</p>
                      <p className="text-muted-foreground text-xs">{row.base_url || row.provider}</p>
                    </td>
                    <td className="text-muted-foreground px-4 py-3 text-xs uppercase">
                      {row.app_type ?? 'custom'}
                    </td>
                    <td className="text-muted-foreground px-4 py-3 text-xs">
                      {row.connection_method ?? 'rest_api'}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          row.status === 'connected'
                            ? 'bg-emerald-500/12 text-emerald-700'
                            : row.status === 'error'
                              ? 'bg-rose-500/12 text-rose-700'
                              : 'bg-muted text-muted-foreground'
                        }`}
                      >
                        {row.status}
                      </span>
                    </td>
                    <td className="text-muted-foreground px-4 py-3 text-xs">
                      {row.tool_count ?? 0} tools · {row.assigned_agent_count ?? 0} agents
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-2">
                        <Switch
                          checked={row.is_enabled ?? true}
                          onCheckedChange={() => void handleToggleEnabled(row)}
                          disabled={!canEdit}
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void handleTestConnection(row.id)}
                          disabled={!canEdit}
                        >
                          Test
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setSelectedIntId(row.id);
                            setTab('tools');
                          }}
                        >
                          <Wrench className="mr-1 h-3.5 w-3.5" /> Tools
                        </Button>
                        {canEdit && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => void handleRevoke(row.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {tab === 'add' && (
        <div className="border-border bg-card space-y-5 rounded-xl border p-6">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Connection Method</Label>
              <select
                value={method}
                onChange={(e) => setMethod(e.target.value as ConnectionMethod)}
                className="border-input bg-background h-9 w-full rounded-lg border px-3 text-sm"
              >
                <option value="rest_api">REST API</option>
                <option value="mcp_server">Remote MCP Server (Streamable HTTP)</option>
                <option value="webhook">Webhook</option>
                <option value="preset">Preconfigured Connector</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Application / Connector</Label>
              <select
                value={provider}
                onChange={(e) => {
                  const p = e.target.value;
                  setProvider(p);
                  const meta = CONNECTOR_CATALOG.find((c) => c.provider === p);
                  if (meta) {
                    setAppType(meta.appType);
                    setAuthType(meta.defaultAuthType);
                  }
                }}
                className="border-input bg-background h-9 w-full rounded-lg border px-3 text-sm"
              >
                {CONNECTOR_CATALOG.map((c) => (
                  <option key={c.provider} value={c.provider}>
                    {c.name} {!c.verified ? '(Unverified / Configurable)' : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Integration Name</Label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Businz CRM Production"
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">
                {method === 'mcp_server' ? 'MCP Server URL (HTTPS)' : 'Base URL (HTTPS)'}
              </Label>
              <Input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.yourcrm.com"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Authentication</Label>
              <select
                value={authType}
                onChange={(e) => setAuthType(e.target.value)}
                className="border-input bg-background h-9 w-full rounded-lg border px-3 text-sm"
              >
                <option value="none">None</option>
                <option value="api_key">API Key</option>
                <option value="bearer">Bearer Token</option>
                <option value="oauth2">OAuth 2.0 Token</option>
                <option value="basic">Basic Auth</option>
                <option value="custom_header">Custom Header</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Application Type</Label>
              <select
                value={appType}
                onChange={(e) => setAppType(e.target.value as AppType)}
                className="border-input bg-background h-9 w-full rounded-lg border px-3 text-sm"
              >
                <option value="crm">CRM</option>
                <option value="erp">ERP</option>
                <option value="inventory">Inventory</option>
                <option value="accounting">Accounting</option>
                <option value="support">Support</option>
                <option value="custom">Custom</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Timeout (ms)</Label>
              <Input
                type="number"
                min={500}
                max={30000}
                value={timeoutMs}
                onChange={(e) => setTimeoutMs(Number(e.target.value))}
              />
            </div>
          </div>

          {method === 'mcp_server' && (
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">MCP Transport</Label>
              <select
                value={mcpTransport}
                onChange={(e) => setMcpTransport(e.target.value)}
                className="border-input bg-background h-9 w-full rounded-lg border px-3 text-sm"
              >
                <option value="streamable_http">Streamable HTTP (Remote HTTPS)</option>
              </select>
            </div>
          )}

          {authType !== 'none' && (
            <div className="border-border/80 bg-card-2/50 grid grid-cols-1 gap-3 rounded-lg border p-3.5 sm:grid-cols-2">
              {authType === 'basic' && (
                <div className="space-y-1">
                  <Label className="text-xs font-medium">Username</Label>
                  <Input
                    value={credUser}
                    onChange={(e) => setCredUser(e.target.value)}
                  />
                </div>
              )}
              {authType === 'custom_header' ? (
                <>
                  <div className="space-y-1">
                    <Label className="text-xs font-medium">Header Name</Label>
                    <Input
                      value={customHeaderName}
                      onChange={(e) => setCustomHeaderName(e.target.value)}
                      placeholder="X-Custom-Token"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-medium">Header Value</Label>
                    <Input
                      type="password"
                      value={customHeaderVal}
                      onChange={(e) => setCustomHeaderVal(e.target.value)}
                    />
                  </div>
                </>
              ) : (
                <div className="space-y-1 sm:col-span-2">
                  <Label className="text-xs font-medium">
                    Credential / Token (encrypted at rest)
                  </Label>
                  <Input
                    type="password"
                    value={credValue}
                    onChange={(e) => setCredValue(e.target.value)}
                    placeholder="Paste API key or token..."
                  />
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end">
            <Button onClick={() => void handleCreate()} disabled={!canEdit || creating}>
              {creating && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              Save Integration
            </Button>
          </div>
        </div>
      )}

      {tab === 'tools' && (
        <div className="space-y-5">
          <div className="border-border bg-card flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
            <div className="flex flex-wrap items-center gap-3">
              <Label className="text-xs font-medium">Integration:</Label>
              <select
                value={selectedIntId}
                onChange={(e) => setSelectedIntId(e.target.value)}
                className="border-input bg-background h-9 rounded-lg border px-3 text-sm"
              >
                {integrations.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                  </option>
                ))}
              </select>
              {agents.length > 0 && (
                <>
                  <Label className="text-xs font-medium">Assign to Agent:</Label>
                  <select
                    value={assignAgentId}
                    onChange={(e) => setAssignAgentId(e.target.value)}
                    className="border-input bg-background h-9 rounded-lg border px-3 text-sm"
                  >
                    {agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </>
              )}
            </div>
            {selectedIntegration?.connection_method === 'mcp_server' && canEdit && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void handleDiscoverMcp()}
                disabled={discovering}
              >
                {discovering ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                )}
                Discover MCP Tools
              </Button>
            )}
          </div>

          {/* Tool list */}
          <div className="border-border bg-card space-y-2 rounded-xl border p-4">
            <h3 className="text-foreground text-sm font-semibold">
              Configured &amp; Discovered Tools ({tools.length})
            </h3>
            {tools.length === 0 ? (
              <p className="text-muted-foreground text-xs">
                No tools configured yet. Add an API tool below or run MCP discovery.
              </p>
            ) : (
              <div className="divide-border divide-y">
                {tools.map((tool) => (
                  <div
                    key={tool.id}
                    className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-foreground text-sm font-medium">
                          {tool.name}
                        </span>
                        <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[10px]">
                          {tool.source_type === 'mcp' ? 'MCP' : `${tool.http_method} ${tool.endpoint_path}`}
                        </span>
                        <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[10px]">
                          {tool.risk_level}
                        </span>
                      </div>
                      <p className="text-muted-foreground text-xs">{tool.description}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {(isOwner || tool.risk_level === 'read_only') && canEdit && (
                        <Button
                          size="sm"
                          variant={tool.is_approved ? 'default' : 'outline'}
                          onClick={() => void handleApproveTool(tool)}
                        >
                          <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                          {tool.is_approved ? 'Approved' : 'Approve & Enable'}
                        </Button>
                      )}
                      {assignAgentId && canEdit && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void handleAssignToolToAgent(tool)}
                        >
                          Grant to Agent
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Add API Tool + Safe Playground */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <div className="border-border bg-card space-y-3 rounded-xl border p-4">
              <h3 className="text-foreground text-sm font-semibold">
                Universal API Tool Builder
              </h3>
              <div className="grid grid-cols-2 gap-2">
                <Input
                  value={newToolName}
                  onChange={(e) => setNewToolName(e.target.value)}
                  placeholder="tool_name (e.g. search_customer)"
                />
                <select
                  value={newToolMethod}
                  onChange={(e) => setNewToolMethod(e.target.value as 'GET' | 'POST' | 'PATCH')}
                  className="border-input bg-background h-9 rounded-lg border px-2 text-sm"
                >
                  <option value="GET">GET</option>
                  <option value="POST">POST</option>
                  <option value="PATCH">PATCH</option>
                </select>
              </div>
              <Input
                value={newToolPath}
                onChange={(e) => setNewToolPath(e.target.value)}
                placeholder="/api/customers/search"
              />
              <Input
                value={newToolDesc}
                onChange={(e) => setNewToolDesc(e.target.value)}
                placeholder="Description for AI agent..."
              />
              <div className="grid grid-cols-2 gap-2">
                <Input
                  value={newToolReq}
                  onChange={(e) => setNewToolReq(e.target.value)}
                  placeholder="Required fields: query, id"
                />
                <select
                  value={newToolRisk}
                  onChange={(e) =>
                    setNewToolRisk(
                      e.target.value as 'read_only' | 'low_risk_write' | 'approval_required'
                    )
                  }
                  className="border-input bg-background h-9 rounded-lg border px-2 text-sm"
                >
                  <option value="read_only">Read only</option>
                  <option value="low_risk_write">Low-risk write</option>
                  <option value="approval_required">Approval required</option>
                </select>
              </div>
              <Input
                value={newToolMap}
                onChange={(e) => setNewToolMap(e.target.value)}
                placeholder='Response mapping JSON: {"price":"data.unit_price"}'
              />
              <Button size="sm" onClick={() => void handleAddTool()} disabled={!canEdit}>
                <Plus className="mr-1 h-3.5 w-3.5" /> Add Tool
              </Button>
            </div>

            <div className="border-border bg-card space-y-3 rounded-xl border p-4">
              <h3 className="text-foreground text-sm font-semibold">
                Safe Integration Testing Playground
              </h3>
              <p className="text-muted-foreground text-xs">
                Write tools default to dry-run mode during testing. Secrets are redacted.
              </p>
              <select
                value={testToolId}
                onChange={(e) => setTestToolId(e.target.value)}
                className="border-input bg-background h-9 w-full rounded-lg border px-3 text-sm"
              >
                {tools.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
              <Input
                value={testInputJson}
                onChange={(e) => setTestInputJson(e.target.value)}
                placeholder='{"query":"Widget"}'
              />
              <Button
                size="sm"
                onClick={() => void handleRunPlayground()}
                disabled={testingTool || !testToolId}
              >
                {testingTool ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Play className="mr-1.5 h-3.5 w-3.5" />
                )}
                Run Safe Test
              </Button>
              {testOutput && (
                <pre className="border-border bg-muted/40 max-h-52 overflow-auto rounded-lg border p-3 text-[11px]">
                  {JSON.stringify(testOutput, null, 2)}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === 'webhooks' && (
        <div className="space-y-4">
          <WebhookAutomationPanel integrations={integrations} />
          <div className="border-border bg-card space-y-4 rounded-xl border p-5">
          <div>
            <h3 className="text-foreground text-sm font-semibold">
              Webhook Event Registry
            </h3>
            <p className="text-muted-foreground text-xs">
              Incoming endpoint per integration: <code>/api/integrations/webhooks/inbound/&lt;integrationId&gt;</code> (HMAC-SHA256 or Bearer verified). Outgoing subscriptions are managed under Settings → API keys.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {WEBHOOK_EVENTS.map((ev) => (
              <div key={ev} className="border-border rounded-lg border p-2.5 text-xs">
                <p className="text-foreground font-mono font-semibold">{ev}</p>
                <p className="text-muted-foreground mt-0.5">
                  {WEBHOOK_EVENT_DESCRIPTIONS[ev]}
                </p>
              </div>
            ))}
          </div>
        </div>
        </div>
      )}

      {tab === 'activity' && (
        <div className="space-y-4">
          <div className="border-border bg-card space-y-2 rounded-xl border p-4">
            <h3 className="text-foreground flex items-center gap-1.5 text-sm font-semibold">
              <ShieldAlert className="h-4 w-4 text-amber-500" />
              Human Approval Requests ({approvals.length})
            </h3>
            {approvals.length === 0 ? (
              <p className="text-muted-foreground text-xs">No approval requests.</p>
            ) : (
              <div className="divide-border divide-y text-xs">
                {approvals.map((a) => (
                  <div
                    key={a.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-2"
                  >
                    <div>
                      <span className="font-semibold">{a.integration_name}</span> ·{' '}
                      <span className="font-mono">{a.tool_name}</span> ({a.status})
                    </div>
                    {a.status === 'pending' && canEdit && (
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          onClick={() => void handleDecision(a.id, 'approve')}
                        >
                          Approve &amp; Execute
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void handleDecision(a.id, 'reject')}
                        >
                          Reject
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="border-border bg-card space-y-2 rounded-xl border p-4">
            <h3 className="text-foreground text-sm font-semibold">
              Tool Execution Audit Log ({executions.length})
            </h3>
            {executions.length === 0 ? (
              <p className="text-muted-foreground text-xs">No tool executions recorded yet.</p>
            ) : (
              <div className="divide-border divide-y text-xs">
                {executions.map((ex) => (
                  <div key={ex.id} className="flex items-center justify-between py-2">
                    <div>
                      <span className="font-semibold">{ex.integration_name}</span> ·{' '}
                      <span className="font-mono">{ex.tool_name}</span>{' '}
                      {ex.error_message && (
                        <span className="text-rose-600">— {ex.error_message}</span>
                      )}
                    </div>
                    <span className="text-muted-foreground">
                      {ex.status} · {ex.duration_ms ?? 0}ms
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
