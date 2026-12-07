'use client';

import { useEffect, useState } from 'react';
import {
  Activity,
  Building2,
  CheckCircle2,
  Clock,
  Loader2,
  PauseOctagon,
  PhoneCall,
  Users,
  XCircle,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';

interface OverviewPayload {
  metrics: {
    totalCompanies: number;
    activeCompanies: number;
    trialCompanies: number;
    expiredTrials: number;
    suspendedCompanies: number;
    totalUsers: number;
    connectedWhatsappAccounts: number;
  };
  platformHealth: {
    status: string;
    dbOk: boolean;
    dbLatencyMs: number;
    activeAdmins: number;
    recentAudits24h: number;
  };
}

export default function SuperAdminDashboardPage() {
  const [data, setData] = useState<OverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/admin/overview', { cache: 'no-store' })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (!active) return;
        if (!res.ok) {
          setError(json.error || 'Failed to load platform metrics');
          return;
        }
        setData(json);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  if (loading) {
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

  const cards = [
    { label: 'Total Companies', value: m.totalCompanies, icon: Building2, tone: '' },
    { label: 'Active Companies', value: m.activeCompanies, icon: CheckCircle2, tone: 'text-emerald-600' },
    { label: 'Trial Companies', value: m.trialCompanies, icon: Clock, tone: 'text-sky-600' },
    { label: 'Expired Trials', value: m.expiredTrials, icon: XCircle, tone: 'text-amber-600' },
    { label: 'Suspended Companies', value: m.suspendedCompanies, icon: PauseOctagon, tone: 'text-rose-600' },
    { label: 'Total Users', value: m.totalUsers, icon: Users, tone: '' },
    { label: 'Connected WhatsApp Accounts', value: m.connectedWhatsappAccounts, icon: PhoneCall, tone: 'text-emerald-600' },
  ];

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Platform Overview
          </h1>
          <p className="text-muted-foreground text-sm">
            Real-time multi-tenant SaaS metrics across BusinzCalls workspaces.
          </p>
        </div>
        <Badge
          variant={h.dbOk ? 'default' : 'destructive'}
          className="w-fit gap-1.5"
        >
          <Activity className="h-3.5 w-3.5" />
          Platform Health: {h.status.toUpperCase()} ({h.dbLatencyMs}ms DB)
        </Badge>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {cards.map((c) => {
          const Icon = c.icon;
          return (
            <Card key={c.label}>
              <CardContent className="pt-5">
                <div className="text-muted-foreground flex items-center justify-between text-xs">
                  <span>{c.label}</span>
                  <Icon className={`h-4 w-4 ${c.tone}`} />
                </div>
                <p className="mt-2 text-2xl font-semibold">{c.value}</p>
              </CardContent>
            </Card>
          );
        })}

        <Card>
          <CardContent className="pt-5">
            <div className="text-muted-foreground flex items-center justify-between text-xs">
              <span>Platform Health</span>
              <Activity className="h-4 w-4 text-emerald-600" />
            </div>
            <p className="mt-2 text-lg font-semibold capitalize">
              {h.status} · {h.dbLatencyMs}ms
            </p>
            <p className="text-muted-foreground mt-0.5 text-xs">
              {h.activeAdmins} active admin(s) · {h.recentAudits24h} audit event(s) (24h)
            </p>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Phase M1 Scope & Pending Modules</CardTitle>
        </CardHeader>
        <CardContent className="text-muted-foreground grid gap-2 text-sm sm:grid-cols-2">
          <div>
            <strong className="text-foreground">Active in Phase M1:</strong> Dashboard, Companies, Admin Users, Audit Logs, Security/MFA Settings.
          </div>
          <div>
            <strong className="text-foreground">Pending (Phase M2/M3):</strong> Trials, Plans, Subscriptions, Usage Metering, Support Desk.
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
