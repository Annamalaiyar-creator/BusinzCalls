'use client';

import { useCallback, useEffect, useState } from 'react';
import { Activity, Bell, Download, Loader2, RefreshCw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

interface MonitoringPayload {
  health: {
    status: 'healthy' | 'degraded';
    checkedAt: string;
    db: { ok: boolean; latencyMs: number };
    webhooks24h: { total: number; failed: number };
    ai24h: { sent: number; failed: number };
    queues: {
      automationPending: number;
      automationFailed: number;
      aiQueued: number;
      integrationSyncPending: number;
      integrationSyncFailed: number;
    };
    storage: { totalFiles: number; totalMb: number };
    recentAlerts: Array<{
      id: string;
      scope_key: string;
      severity: string;
      title: string;
      dispatched_at: string;
    }>;
  };
  pricing: Array<{
    id: string;
    provider: string;
    model: string;
    input_price_per_1m: number;
    output_price_per_1m: number;
    currency: string;
    pricing_version: number;
  }>;
}

export default function AdminMonitoringPage() {
  const [data, setData] = useState<MonitoringPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [provider, setProvider] = useState('openai');
  const [model, setModel] = useState('gpt-4o-mini');
  const [inPrice, setInPrice] = useState('0.15');
  const [outPrice, setOutPrice] = useState('0.60');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async (refresh = false) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/admin/monitoring${refresh ? '?refresh=1' : ''}`, {
        cache: 'no-store',
      });
      if (res.ok) setData(await res.json());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleRunAlerts() {
    setNotice(null);
    const res = await fetch('/api/admin/monitoring', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'evaluate_alerts' }),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok) {
      setNotice(`Evaluated ${json.checkedCompanies} companies; dispatched ${json.dispatchedAlerts} new quota alert(s).`);
      await load(true);
    }
  }

  async function handleSavePricing(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setNotice(null);
    try {
      const res = await fetch('/api/admin/monitoring', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'upsert_pricing',
          provider,
          model,
          inputPricePer1m: Number(inPrice),
          outputPricePer1m: Number(outPrice),
        }),
      });
      if (res.ok) {
        setNotice(`Saved pricing version for ${provider}/${model}.`);
        await load(true);
      }
    } finally {
      setSaving(false);
    }
  }

  if (loading && !data) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
      </div>
    );
  }

  if (!data) return null;
  const h = data.health;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight">
            <Activity className="h-5 w-5" />
            System Health, Alerts & Cost Pricing
          </h1>
          <p className="text-muted-foreground text-xs">
            Cached health telemetry (15s TTL), threshold alerts, AI cost estimates, and CSV exports.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => void handleRunAlerts()}>
            <Bell className="mr-1.5 h-3.5 w-3.5" />
            Evaluate Quota Alerts
          </Button>
          <Button size="sm" variant="outline" onClick={() => void load(true)}>
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            Refresh
          </Button>
        </div>
      </div>

      {notice && (
        <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-sm">Database</CardTitle></CardHeader>
          <CardContent className="text-xs">
            <Badge variant={h.db.ok ? 'default' : 'destructive'}>{h.db.ok ? 'Connected' : 'Down'}</Badge>
            <div className="mt-1 text-muted-foreground">Latency: {h.db.latencyMs} ms</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-sm">Webhooks (24h)</CardTitle></CardHeader>
          <CardContent className="text-xs">
            <div className="text-lg font-semibold">{h.webhooks24h.total}</div>
            <div className="text-muted-foreground">Failed: {h.webhooks24h.failed}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-sm">Queues & Cron</CardTitle></CardHeader>
          <CardContent className="text-xs">
            <div>Pending: {h.queues.automationPending + h.queues.aiQueued + h.queues.integrationSyncPending}</div>
            <div className="text-rose-600">Failed: {h.queues.automationFailed + h.queues.integrationSyncFailed}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-sm">Storage</CardTitle></CardHeader>
          <CardContent className="text-xs">
            <div className="text-lg font-semibold">{h.storage.totalMb} MB</div>
            <div className="text-muted-foreground">{h.storage.totalFiles} stored files</div>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">CSV Report Exports</CardTitle>
          <CardDescription>Audited exports excluding tokens, credentials, and message contents.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          {[
            ['company_usage', 'Company Usage'],
            ['ai_usage', 'AI Usage'],
            ['integration_failures', 'Integration Failures'],
            ['platform_activity', 'Platform Activity'],
          ].map(([type, label]) => (
            <a key={type} href={`/api/admin/monitoring/export?type=${type}&preset=last_30d`}>
              <Button size="sm" variant="outline">
                <Download className="mr-1.5 h-3.5 w-3.5" />
                {label}
              </Button>
            </a>
          ))}
        </CardContent>
      </Card>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">AI Provider Cost Pricing (Estimates)</CardTitle>
            <CardDescription>Versioned USD per 1M tokens for non-billed cost estimation.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            <form onSubmit={handleSavePricing} className="grid gap-2 sm:grid-cols-5">
              <div><Label>Provider</Label><Input className="h-8 text-xs" value={provider} onChange={(e) => setProvider(e.target.value)} /></div>
              <div className="sm:col-span-2"><Label>Model</Label><Input className="h-8 text-xs" value={model} onChange={(e) => setModel(e.target.value)} /></div>
              <div><Label>In / 1M</Label><Input className="h-8 text-xs" type="number" step="0.0001" value={inPrice} onChange={(e) => setInPrice(e.target.value)} /></div>
              <div className="flex items-end gap-1">
                <div className="flex-1"><Label>Out / 1M</Label><Input className="h-8 text-xs" type="number" step="0.0001" value={outPrice} onChange={(e) => setOutPrice(e.target.value)} /></div>
                <Button size="sm" type="submit" disabled={saving}>Save</Button>
              </div>
            </form>

            <div className="overflow-x-auto rounded border">
              <table className="w-full text-left text-xs">
                <thead className="bg-muted/40 border-b text-muted-foreground">
                  <tr>
                    <th className="px-3 py-1.5">Provider / Model</th>
                    <th className="px-3 py-1.5">Input / 1M</th>
                    <th className="px-3 py-1.5">Output / 1M</th>
                    <th className="px-3 py-1.5">Version</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {data.pricing.map((p) => (
                    <tr key={p.id}>
                      <td className="px-3 py-1.5 font-medium">{p.provider} / {p.model}</td>
                      <td className="px-3 py-1.5">{p.currency} {p.input_price_per_1m}</td>
                      <td className="px-3 py-1.5">{p.currency} {p.output_price_per_1m}</td>
                      <td className="px-3 py-1.5">v{p.pricing_version}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">Recent Threshold & System Alerts</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            {h.recentAlerts.length === 0 ? (
              <p className="text-muted-foreground">No alerts dispatched yet.</p>
            ) : (
              h.recentAlerts.map((a) => (
                <div key={a.id} className="flex items-center justify-between rounded border px-2.5 py-2">
                  <div>
                    <Badge variant={a.severity === 'critical' ? 'destructive' : 'outline'} className="mr-1.5">
                      {a.severity}
                    </Badge>
                    <span>{a.title}</span>
                  </div>
                  <span className="text-muted-foreground">{a.dispatched_at.slice(0, 10)}</span>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
