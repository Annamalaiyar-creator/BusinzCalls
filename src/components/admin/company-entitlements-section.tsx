'use client';

import { useCallback, useEffect, useState } from 'react';
import { Layers, Loader2, RotateCcw, Save } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  QUOTA_KEYS,
  QUOTA_LABELS,
  type LimitMode,
  type LimitSpec,
  type QuotaKey,
} from '@/lib/entitlements/plans';

interface EntitlementDetails {
  terms: {
    planId: string | null;
    planCode: string | null;
    planName: string | null;
    versionNumber: number | null;
    pendingPlanId: string | null;
    inheritedLimits: Record<QuotaKey, LimitSpec>;
    effectiveLimits: Record<QuotaKey, LimitSpec>;
    overriddenLimitKeys: QuotaKey[];
  };
  usage: Record<string, number>;
  period: {
    ai_requests_used: number;
    ai_input_tokens_used: number;
    ai_output_tokens_used: number;
    broadcast_recipients_used: number;
    api_requests_used: number;
    crm_operations_used: number;
  };
  overLimit: QuotaKey[];
  history: Array<{
    id: string;
    action: string;
    reason: string;
    created_at: string;
    admin_email: string | null;
  }>;
  availablePlans: Array<{ id: string; name: string; code: string; version_number: number }>;
}

function formatSpec(spec: LimitSpec) {
  if (spec.mode === 'unlimited') return 'Unlimited';
  if (spec.mode === 'disabled') return 'Disabled (0)';
  return String(spec.limit ?? 0);
}

export function CompanyEntitlementsSection({ companyId }: { companyId: string }) {
  const [data, setData] = useState<EntitlementDetails | null>(null);
  const [loading, setLoading] = useState(true);
  const [planId, setPlanId] = useState('');
  const [assignMode, setAssignMode] = useState<'immediate' | 'next_renewal'>('immediate');
  const [reason, setReason] = useState('');
  const [overrideKey, setOverrideKey] = useState<QuotaKey>('employees');
  const [overrideMode, setOverrideMode] = useState<LimitMode>('limited');
  const [overrideLimit, setOverrideLimit] = useState('25');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/admin/companies/${companyId}/entitlements`, {
        cache: 'no-store',
      });
      if (!res.ok) return;
      const json = await res.json();
      setData(json);
      if (!planId && json.terms?.planId) setPlanId(json.terms.planId);
      else if (!planId && json.availablePlans?.[0]?.id) setPlanId(json.availablePlans[0].id);
    } finally {
      setLoading(false);
    }
  }, [companyId, planId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleAssignPlan() {
    if (!planId || !reason.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(`/api/admin/companies/${companyId}/entitlements`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'assign_plan',
          planId,
          mode: assignMode,
          reason,
        }),
      });
      if (res.ok) {
        setReason('');
        setMsg(assignMode === 'next_renewal' ? 'Scheduled plan change for next renewal.' : 'Assigned plan immediately.');
        await load();
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveOverride() {
    if (!reason.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(`/api/admin/companies/${companyId}/entitlements`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update_overrides',
          limitOverrides: {
            [overrideKey]: {
              mode: overrideMode,
              limit: overrideMode === 'limited' ? Number(overrideLimit) || 1 : overrideMode === 'disabled' ? 0 : null,
            },
          },
          reason,
        }),
      });
      if (res.ok) {
        setReason('');
        setMsg(`Updated override for ${QUOTA_LABELS[overrideKey]}.`);
        await load();
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleResetOverride(key: QuotaKey) {
    const why = window.prompt(`Reset "${QUOTA_LABELS[key]}" override to plan default. Enter reason:`);
    if (!why?.trim()) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/admin/companies/${companyId}/entitlements`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update_overrides',
          resetLimitKeys: [key],
          reason: why,
        }),
      });
      if (res.ok) await load();
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <Card>
        <CardContent className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading Plans & Limits...
        </CardContent>
      </Card>
    );
  }

  if (!data) return null;

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <Layers className="h-4 w-4" />
              Plans & Quota Overrides
            </CardTitle>
            <CardDescription>
              Assigned: <strong>{data.terms.planName ?? 'Legacy'}</strong> (v{data.terms.versionNumber ?? 1})
              {data.terms.pendingPlanId ? ' · Pending plan change scheduled at next renewal' : ''}
            </CardDescription>
          </div>
          {data.overLimit.length > 0 && (
            <Badge variant="destructive">Over Limit: {data.overLimit.join(', ')}</Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4 text-xs">
        {msg && (
          <div className="rounded border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-emerald-700 dark:text-emerald-300">
            {msg}
          </div>
        )}

        <div className="grid gap-3 rounded-md border p-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label className="text-xs">Assign / Upgrade / Schedule Downgrade</Label>
            <div className="flex flex-wrap gap-2">
              <select
                className="rounded border bg-background px-2 py-1.5 text-xs"
                value={planId}
                onChange={(e) => setPlanId(e.target.value)}
              >
                {data.availablePlans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} (v{p.version_number})
                  </option>
                ))}
              </select>
              <select
                className="rounded border bg-background px-2 py-1.5 text-xs"
                value={assignMode}
                onChange={(e) => setAssignMode(e.target.value as 'immediate' | 'next_renewal')}
              >
                <option value="immediate">Immediate</option>
                <option value="next_renewal">At Next Renewal</option>
              </select>
              <Button size="sm" variant="outline" disabled={busy || !reason.trim()} onClick={() => void handleAssignPlan()}>
                Apply Plan
              </Button>
            </div>
          </div>

          <div className="space-y-2">
            <Label className="text-xs">Override Specific Limit</Label>
            <div className="flex flex-wrap gap-1.5">
              <select
                className="rounded border bg-background px-2 py-1.5 text-xs"
                value={overrideKey}
                onChange={(e) => setOverrideKey(e.target.value as QuotaKey)}
              >
                {QUOTA_KEYS.map((k) => (
                  <option key={k} value={k}>
                    {QUOTA_LABELS[k]}
                  </option>
                ))}
              </select>
              <select
                className="rounded border bg-background px-2 py-1.5 text-xs"
                value={overrideMode}
                onChange={(e) => setOverrideMode(e.target.value as LimitMode)}
              >
                <option value="disabled">Disabled</option>
                <option value="limited">Limited</option>
                <option value="unlimited">Unlimited</option>
              </select>
              {overrideMode === 'limited' && (
                <Input
                  type="number"
                  min={1}
                  className="h-7 w-20 text-xs"
                  value={overrideLimit}
                  onChange={(e) => setOverrideLimit(e.target.value)}
                />
              )}
              <Button size="sm" variant="outline" disabled={busy || !reason.trim()} onClick={() => void handleSaveOverride()}>
                <Save className="mr-1 h-3 w-3" />
                Save
              </Button>
            </div>
          </div>

          <div className="sm:col-span-2">
            <Input
              placeholder="Administrative reason (required for plan assignment or override changes)..."
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        </div>

        <div className="overflow-x-auto rounded border">
          <table className="w-full text-left text-xs">
            <thead className="border-b bg-muted/40 text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Resource / Metric</th>
                <th className="px-3 py-2 font-medium">Plan Default</th>
                <th className="px-3 py-2 font-medium">Effective</th>
                <th className="px-3 py-2 font-medium">Current Usage</th>
                <th className="px-3 py-2 font-medium text-right">Override</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {QUOTA_KEYS.map((k) => {
                const isOv = data.terms.overriddenLimitKeys.includes(k);
                const isOver = data.overLimit.includes(k);
                const current =
                  k === 'ai_requests'
                    ? data.period.ai_requests_used
                    : k === 'ai_tokens'
                      ? data.period.ai_input_tokens_used + data.period.ai_output_tokens_used
                      : k === 'broadcast_recipients'
                        ? data.period.broadcast_recipients_used
                        : data.usage[k] ?? 0;
                return (
                  <tr key={k}>
                    <td className="px-3 py-2 font-medium">{QUOTA_LABELS[k]}</td>
                    <td className="px-3 py-2 text-muted-foreground">
                      {formatSpec(data.terms.inheritedLimits[k])}
                    </td>
                    <td className="px-3 py-2">
                      <span className={isOver ? 'font-semibold text-destructive' : 'font-medium'}>
                        {formatSpec(data.terms.effectiveLimits[k])}
                      </span>
                      {isOv && (
                        <Badge variant="outline" className="ml-1.5 text-[10px]">
                          Override
                        </Badge>
                      )}
                    </td>
                    <td className="px-3 py-2">{current}</td>
                    <td className="px-3 py-2 text-right">
                      {isOv && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-[11px]"
                          onClick={() => void handleResetOverride(k)}
                        >
                          <RotateCcw className="mr-1 h-3 w-3" />
                          Reset
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {data.history.length > 0 && (
          <div className="space-y-1.5">
            <p className="font-medium text-muted-foreground">Entitlement History</p>
            {data.history.slice(0, 5).map((h) => (
              <div key={h.id} className="flex items-center justify-between rounded border px-2.5 py-1.5">
                <span>
                  <strong>{h.action}</strong> — {h.reason}
                </span>
                <span className="text-muted-foreground">
                  {h.admin_email ?? 'system'} · {h.created_at.slice(0, 10)}
                </span>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
