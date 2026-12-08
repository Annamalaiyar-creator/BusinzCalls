'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Bot,
  Building2,
  Download,
  Loader2,
  PhoneCall,
  PlugZap,
  RefreshCw,
  Users,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

interface OverviewPayload {
  range: { preset: string; startIso: string; endIso: string };
  metrics: {
    totalCompanies: number;
    activeCompanies: number;
    trialCompanies: number;
    expiredTrials: number;
    suspendedCompanies: number;
    cancelledCompanies: number;
    newCompaniesInPeriod: number;
    totalUsers: number;
    activeEmployees: number;
    owners: number;
    admins: number;
    managers: number;
    employees: number;
    recentlyActiveUsers24h: number;
    pendingInvitations: number;
    connectedWhatsappAccounts: number;
    disconnectedWhatsappAccounts: number;
    failedWhatsappAccounts: number;
    webhookEvents: number;
    webhookDeliveryFailures: number;
    incomingMessages: number;
    outgoingMessages: number;
    messageDeliveryFailures: number;
    aiRequests: number;
    aiInputTokens: number;
    aiOutputTokens: number;
    aiTotalTokens: number;
    aiProviderErrors: number;
    activeAiAgents: number;
    estimatedAiCost: {
      amount: number;
      currency: string;
      isEstimate: boolean;
    };
    activeCrmIntegrations: number;
    mcpConnections: number;
    apiKeys: number;
    apiRequests: number;
    crmOperations: number;
    failedIntegrationSyncs: number;
  };
  platformHealth: {
    status: string;
    dbOk: boolean;
    dbLatencyMs: number;
    queueBacklog: number;
    failedJobs: number;
  };
  companies: Array<{
    id: string;
    name: string;
    status: string;
    access_type: string;
    employees: number;
    whatsapp_connected: number;
    ai_requests_used: number;
    api_requests_used: number;
  }>;
}

export default function SuperAdminDashboardPage() {
  const [data, setData] = useState<OverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [preset, setPreset] = useState('last_30d');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [companyId, setCompanyId] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ preset });
      if (preset === 'custom' && customStart && customEnd) {
        params.set('start', new Date(customStart).toISOString());
        params.set('end', new Date(customEnd).toISOString());
      }
      if (companyId) params.set('companyId', companyId);

      const res = await fetch(`/api/admin/overview?${params.toString()}`, {
        cache: 'no-store',
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json.error || 'Failed to load platform metrics');
        return;
      }
      setData(json);
    } finally {
      setLoading(false);
    }
  }, [preset, customStart, customEnd, companyId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading && !data) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <Card className="mx-auto max-w-lg">
        <CardContent className="py-10 text-center text-sm text-rose-600">
          {error || 'Unable to load dashboard'}
        </CardContent>
      </Card>
    );
  }

  const m = data.metrics;
  const h = data.platformHealth;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Platform Overview & Usage</h1>
          <p className="text-muted-foreground text-xs">
            UTC-aligned platform telemetry. Private customer messages and credentials are never exposed.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            className="h-8 rounded-md border bg-background px-2.5 text-xs"
            value={preset}
            onChange={(e) => setPreset(e.target.value)}
          >
            <option value="today">Today</option>
            <option value="yesterday">Yesterday</option>
            <option value="last_7d">Last 7 days</option>
            <option value="last_30d">Last 30 days</option>
            <option value="current_billing">Current billing period</option>
            <option value="previous_billing">Previous billing period</option>
            <option value="custom">Custom range</option>
          </select>
          {preset === 'custom' && (
            <>
              <Input
                type="date"
                className="h-8 w-36 text-xs"
                value={customStart}
                onChange={(e) => setCustomStart(e.target.value)}
              />
              <Input
                type="date"
                className="h-8 w-36 text-xs"
                value={customEnd}
                onChange={(e) => setCustomEnd(e.target.value)}
              />
            </>
          )}
          <select
            className="h-8 max-w-[180px] rounded-md border bg-background px-2 text-xs"
            value={companyId}
            onChange={(e) => setCompanyId(e.target.value)}
          >
            <option value="">All Companies</option>
            {data.companies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <Button size="sm" variant="outline" onClick={() => void load()} disabled={loading}>
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            Refresh
          </Button>
          <a
            href={`/api/admin/monitoring/export?type=company_usage&preset=${encodeURIComponent(preset)}${companyId ? `&companyId=${encodeURIComponent(companyId)}` : ''}`}
          >
            <Button size="sm" variant="outline">
              <Download className="mr-1.5 h-3.5 w-3.5" />
              Export CSV
            </Button>
          </a>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Building2 className="h-4 w-4 text-primary" />
              Companies
            </CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-3 gap-2 text-xs">
            <div><span className="text-muted-foreground">Total</span><div className="text-lg font-semibold">{m.totalCompanies}</div></div>
            <div><span className="text-muted-foreground">Active</span><div className="text-lg font-semibold text-emerald-600">{m.activeCompanies}</div></div>
            <div><span className="text-muted-foreground">Trial</span><div className="text-lg font-semibold text-sky-600">{m.trialCompanies}</div></div>
            <div><span className="text-muted-foreground">Expired</span><div className="font-medium text-amber-600">{m.expiredTrials}</div></div>
            <div><span className="text-muted-foreground">Suspended</span><div className="font-medium text-rose-600">{m.suspendedCompanies}</div></div>
            <div><span className="text-muted-foreground">New</span><div className="font-medium">{m.newCompaniesInPeriod}</div></div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Users className="h-4 w-4 text-primary" />
              Users & Employees
            </CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-3 gap-2 text-xs">
            <div><span className="text-muted-foreground">Users</span><div className="text-lg font-semibold">{m.totalUsers}</div></div>
            <div><span className="text-muted-foreground">Active Emp</span><div className="text-lg font-semibold">{m.activeEmployees}</div></div>
            <div><span className="text-muted-foreground">24h Active</span><div className="text-lg font-semibold">{m.recentlyActiveUsers24h}</div></div>
            <div><span className="text-muted-foreground">Owners/Adm</span><div className="font-medium">{m.owners}/{m.admins}</div></div>
            <div><span className="text-muted-foreground">Mgrs/Emp</span><div className="font-medium">{m.managers}/{m.employees}</div></div>
            <div><span className="text-muted-foreground">Invites</span><div className="font-medium">{m.pendingInvitations}</div></div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <PhoneCall className="h-4 w-4 text-primary" />
              WhatsApp & Messaging
            </CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-3 gap-2 text-xs">
            <div><span className="text-muted-foreground">Connected</span><div className="text-lg font-semibold text-emerald-600">{m.connectedWhatsappAccounts}</div></div>
            <div><span className="text-muted-foreground">Inbound</span><div className="text-lg font-semibold">{m.incomingMessages}</div></div>
            <div><span className="text-muted-foreground">Outbound</span><div className="text-lg font-semibold">{m.outgoingMessages}</div></div>
            <div><span className="text-muted-foreground">Disconn</span><div className="font-medium">{m.disconnectedWhatsappAccounts}</div></div>
            <div><span className="text-muted-foreground">Msg Fail</span><div className="font-medium text-rose-600">{m.messageDeliveryFailures}</div></div>
            <div><span className="text-muted-foreground">WH Fail</span><div className="font-medium text-amber-600">{m.webhookDeliveryFailures}</div></div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Bot className="h-4 w-4 text-primary" />
              AI Metering & Est. Cost
            </CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-3 gap-2 text-xs">
            <div><span className="text-muted-foreground">Requests</span><div className="text-lg font-semibold">{m.aiRequests}</div></div>
            <div><span className="text-muted-foreground">Total Tok</span><div className="text-lg font-semibold">{m.aiTotalTokens.toLocaleString()}</div></div>
            <div>
              <span className="text-muted-foreground">Est. Cost</span>
              <div className="text-lg font-semibold">${m.estimatedAiCost.amount.toFixed(4)}</div>
            </div>
            <div><span className="text-muted-foreground">In/Out</span><div className="font-medium">{m.aiInputTokens}/{m.aiOutputTokens}</div></div>
            <div><span className="text-muted-foreground">Agents</span><div className="font-medium">{m.activeAiAgents}</div></div>
            <div><span className="text-muted-foreground">Errors</span><div className="font-medium text-rose-600">{m.aiProviderErrors}</div></div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <PlugZap className="h-4 w-4 text-primary" />
              Integrations & API
            </CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-3 gap-2 text-xs">
            <div><span className="text-muted-foreground">CRM Active</span><div className="text-lg font-semibold">{m.activeCrmIntegrations}</div></div>
            <div><span className="text-muted-foreground">MCP</span><div className="text-lg font-semibold">{m.mcpConnections}</div></div>
            <div><span className="text-muted-foreground">API Req</span><div className="text-lg font-semibold">{m.apiRequests}</div></div>
            <div><span className="text-muted-foreground">API Keys</span><div className="font-medium">{m.apiKeys}</div></div>
            <div><span className="text-muted-foreground">CRM Ops</span><div className="font-medium">{m.crmOperations}</div></div>
            <div><span className="text-muted-foreground">Sync Fail</span><div className="font-medium text-rose-600">{m.failedIntegrationSyncs}</div></div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center justify-between text-sm">
              <span className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-primary" />
                System Health
              </span>
              <Badge variant={h.status === 'healthy' ? 'default' : 'destructive'}>
                {h.status}
              </Badge>
            </CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-2 gap-2 text-xs">
            <div><span className="text-muted-foreground">DB Latency</span><div className="text-lg font-semibold">{h.dbLatencyMs} ms</div></div>
            <div><span className="text-muted-foreground">Queue Backlog</span><div className="text-lg font-semibold">{h.queueBacklog}</div></div>
            <div><span className="text-muted-foreground">Failed Jobs</span><div className="font-medium text-rose-600">{h.failedJobs}</div></div>
            <div>
              <Link href="/admin/monitoring" className="text-primary font-medium hover:underline">
                Open Health & Alerts →
              </Link>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Company Usage Breakdown</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-muted/40 border-b text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Company</th>
                  <th className="px-4 py-2 font-medium">Status</th>
                  <th className="px-4 py-2 font-medium">Employees</th>
                  <th className="px-4 py-2 font-medium">WhatsApp</th>
                  <th className="px-4 py-2 font-medium">AI Requests</th>
                  <th className="px-4 py-2 font-medium">API Requests</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {data.companies.map((c) => (
                  <tr key={c.id} className="hover:bg-muted/20">
                    <td className="px-4 py-2 font-medium">
                      <Link href={`/admin/companies/${c.id}`} className="hover:underline">
                        {c.name}
                      </Link>
                    </td>
                    <td className="px-4 py-2">
                      <Badge variant="outline" className="capitalize">{c.status}</Badge>
                    </td>
                    <td className="px-4 py-2">{c.employees}</td>
                    <td className="px-4 py-2">{c.whatsapp_connected}</td>
                    <td className="px-4 py-2">{c.ai_requests_used}</td>
                    <td className="px-4 py-2">{c.api_requests_used}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
