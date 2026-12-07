'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, Loader2, ShieldAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

interface EntitlementResponse {
  role: string;
  canManageBilling: boolean;
  entitlement: {
    companyName: string;
    timezone?: string;
    accessType?: string;
    effectiveState: string;
    expiryBehavior?: string;
    isExpired: boolean;
    isReadOnly: boolean;
    isBlocked: boolean;
    trialStartsAt?: string | null;
    trialEndsAt?: string | null;
    trialGraceEndsAt?: string | null;
    subscriptionEndsAt?: string | null;
    daysRemaining: number | null;
    graceDaysRemaining: number | null;
    configuredLimits?: Record<string, number | null | undefined>;
    enforcedLimits?: Record<string, boolean>;
    enabledFeatures: Record<string, boolean>;
  };
  usage?: {
    employees: number;
    whatsappAccounts: number;
    aiAgents: number;
  };
  planTerms?: {
    planName: string | null;
    planCode: string | null;
    versionNumber: number | null;
    effectiveLimits: Record<string, { mode: string; limit: number | null }>;
    effectiveFeatures: Record<string, boolean>;
  };
  resourceUsage?: Record<string, number>;
  periodUsage?: {
    ai_requests_used: number;
    ai_input_tokens_used: number;
    ai_output_tokens_used: number;
    broadcast_recipients_used: number;
    api_requests_used: number;
    crm_operations_used: number;
  };
  overLimitQuotas?: string[];
  renewalRequests?: Array<{
    id: string;
    requested_plan: string;
    notes: string | null;
    status: string;
    created_at: string;
  }>;
}

function formatInTz(iso?: string | null, tz = 'Asia/Kolkata') {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: tz,
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(d);
  } catch {
    return d.toISOString();
  }
}

export function SubscriptionPanel() {
  const [data, setData] = useState<EntitlementResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [requestedPlan, setRequestedPlan] = useState('paid_monthly');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/account/entitlement', { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to load subscription info');
      setData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load subscription info');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleRequestRenewal(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setSuccessMsg(null);
    setError(null);
    try {
      const res = await fetch('/api/account/entitlement', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestedPlan, notes }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to submit renewal request');
      setNotes('');
      setSuccessMsg('Renewal request sent to BusinzCalls administration.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to submit request');
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading subscription status...
      </div>
    );
  }

  if (!data) {
    return (
      <Card>
        <CardContent className="py-6 text-sm text-destructive">
          {error || 'Unable to load subscription details.'}
        </CardContent>
      </Card>
    );
  }

  const { entitlement, canManageBilling, usage, planTerms, resourceUsage, periodUsage, overLimitQuotas, renewalRequests } = data;
  const tz = entitlement.timezone || 'Asia/Kolkata';

  if (!canManageBilling) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Workspace Access Status</CardTitle>
          <CardDescription>
            Subscription and billing management is restricted to company owners and administrators.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <div className="flex items-center gap-2">
            <span className="text-muted-foreground">Status:</span>
            <Badge variant={entitlement.isExpired ? 'destructive' : 'secondary'}>
              {entitlement.effectiveState.replace(/_/g, ' ')}
            </Badge>
          </div>
          {entitlement.isExpired && (
            <p className="text-muted-foreground">
              This workspace&apos;s trial or subscription has expired. Please contact your company owner to renew access.
            </p>
          )}
        </CardContent>
      </Card>
    );
  }

  const features = Object.entries(
    planTerms?.effectiveFeatures ?? entitlement.enabledFeatures ?? {}
  );
  const effLimits = planTerms?.effectiveLimits ?? {};

  const meterRows: Array<{ key: string; label: string; used: number }> = [
    { key: 'employees', label: 'Employees', used: resourceUsage?.employees ?? usage?.employees ?? 0 },
    { key: 'whatsapp_accounts', label: 'WhatsApp Accounts', used: resourceUsage?.whatsapp_accounts ?? usage?.whatsappAccounts ?? 0 },
    { key: 'ai_agents', label: 'AI Agents', used: resourceUsage?.ai_agents ?? usage?.aiAgents ?? 0 },
    { key: 'ai_requests', label: 'AI Requests (Period)', used: periodUsage?.ai_requests_used ?? 0 },
    { key: 'ai_tokens', label: 'AI Tokens (Period)', used: (periodUsage?.ai_input_tokens_used ?? 0) + (periodUsage?.ai_output_tokens_used ?? 0) },
    { key: 'crm_integrations', label: 'CRM Integrations', used: resourceUsage?.crm_integrations ?? 0 },
    { key: 'storage_mb', label: 'Storage (MB)', used: resourceUsage?.storage_mb ?? 0 },
  ];

  return (
    <div className="space-y-5">
      {entitlement.isExpired && (
        <div className="flex items-start gap-3 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
          <div>
            <p className="font-medium text-destructive">
              {entitlement.isBlocked
                ? 'Workspace Access Blocked — Subscription Expired'
                : 'Workspace in Read-Only Mode — Trial/Subscription Expired'}
            </p>
            <p className="mt-1 text-muted-foreground">
              {entitlement.isBlocked
                ? 'Operational workspace modules are temporarily restricted. Submit a renewal request below.'
                : 'Historical conversations and records remain readable, while outbound WhatsApp messaging, AI auto-replies, broadcasts, and mutations are disabled.'}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Note: Restricting BusinzCalls access does not disable your independent WhatsApp Business mobile app or stop external Meta activity.
            </p>
          </div>
        </div>
      )}

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-base">
                Subscription & Trial Overview
                {planTerms?.planName ? ` — ${planTerms.planName}` : ''}
              </CardTitle>
              <CardDescription>
                {planTerms?.versionNumber ? `Plan v${planTerms.versionNumber} · ` : ''}
                Times shown in company timezone ({tz}).
              </CardDescription>
            </div>
            <Badge variant={entitlement.isExpired ? 'destructive' : 'default'}>
              {entitlement.effectiveState.replace(/_/g, ' ')}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-md border p-3">
            <p className="text-xs text-muted-foreground">Access Type</p>
            <p className="mt-1 font-medium capitalize">
              {(entitlement.accessType ?? 'paid').replace(/_/g, ' ')}
            </p>
          </div>
          <div className="rounded-md border p-3">
            <p className="text-xs text-muted-foreground">Remaining Days</p>
            <p className="mt-1 flex items-center gap-1.5 font-medium">
              <Clock className="h-3.5 w-3.5 text-muted-foreground" />
              {entitlement.daysRemaining !== null ? `${entitlement.daysRemaining} day(s)` : 'Unlimited'}
            </p>
          </div>
          <div className="rounded-md border p-3">
            <p className="text-xs text-muted-foreground">Trial Start</p>
            <p className="mt-1 text-sm font-medium">
              {formatInTz(entitlement.trialStartsAt, tz)}
            </p>
          </div>
          <div className="rounded-md border p-3">
            <p className="text-xs text-muted-foreground">
              {entitlement.accessType === 'free_trial' ? 'Trial Expiry' : 'Subscription End'}
            </p>
            <p className="mt-1 text-sm font-medium">
              {formatInTz(
                entitlement.accessType === 'free_trial'
                  ? entitlement.trialEndsAt
                  : entitlement.subscriptionEndsAt,
                tz
              )}
            </p>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-5 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Enabled Features</CardTitle>
            <CardDescription>Enforced server-side on API and worker execution.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            {features.map(([key, enabled]) => (
              <div key={key} className="flex items-center justify-between rounded border px-3 py-2">
                <span className="capitalize">{key.replace(/_/g, ' ')}</span>
                <Badge variant={enabled ? 'secondary' : 'outline'}>
                  {enabled ? 'Enabled (Enforced)' : 'Disabled (Enforced)'}
                </Badge>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Usage & Enforced Quotas</CardTitle>
            <CardDescription>
              Active resource counts and billing-period usage enforced server-side.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            {overLimitQuotas && overLimitQuotas.length > 0 && (
              <div className="rounded border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                Over-limit state on: {overLimitQuotas.join(', ')}. Existing data is preserved; new creation is paused until upgraded.
              </div>
            )}
            {meterRows.map((row) => {
              const spec = effLimits[row.key];
              const isUnlimited = !spec || spec.mode === 'unlimited';
              const isDisabled = spec?.mode === 'disabled';
              const limitNum = spec?.limit ?? 0;
              const pct = !isUnlimited && limitNum > 0 ? Math.min(100, Math.round((row.used / limitNum) * 100)) : 0;
              const over = overLimitQuotas?.includes(row.key);
              return (
                <div key={row.key} className="space-y-1 rounded border px-3 py-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium">{row.label}</span>
                    <span className={over ? 'font-semibold text-destructive' : ''}>
                      {row.used} / {isUnlimited ? 'Unlimited' : isDisabled ? 'Disabled (0)' : limitNum}
                    </span>
                  </div>
                  {!isUnlimited && !isDisabled && (
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={over ? 'h-full bg-destructive' : 'h-full bg-primary'}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Request Upgrade or Renewal</CardTitle>
          <CardDescription>
            Submit a renewal or plan upgrade request to the BusinzCalls platform team.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleRequestRenewal} className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label htmlFor="requestedPlan">Desired Plan / Cycle</Label>
                <Input
                  id="requestedPlan"
                  value={requestedPlan}
                  onChange={(e) => setRequestedPlan(e.target.value)}
                  placeholder="paid_monthly / paid_annual"
                />
              </div>
              <div>
                <Label htmlFor="renewalNotes">Notes</Label>
                <Textarea
                  id="renewalNotes"
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Optional billing contact or payment details..."
                />
              </div>
            </div>
            {error && (
              <p className="flex items-center gap-1.5 text-xs text-destructive">
                <ShieldAlert className="h-3.5 w-3.5" />
                {error}
              </p>
            )}
            {successMsg && (
              <p className="flex items-center gap-1.5 text-xs text-emerald-600">
                <CheckCircle2 className="h-3.5 w-3.5" />
                {successMsg}
              </p>
            )}
            <Button type="submit" disabled={submitting} size="sm">
              {submitting ? 'Submitting...' : 'Submit Renewal Request'}
            </Button>
          </form>

          {renewalRequests && renewalRequests.length > 0 && (
            <div className="mt-4 border-t pt-3">
              <p className="mb-2 text-xs font-medium text-muted-foreground">Recent Requests</p>
              <div className="space-y-1.5 text-xs">
                {renewalRequests.map((req) => (
                  <div key={req.id} className="flex items-center justify-between rounded border px-2.5 py-1.5">
                    <span>
                      <strong>{req.requested_plan}</strong>
                      {req.notes ? ` — ${req.notes}` : ''}
                    </span>
                    <Badge variant="outline">{req.status}</Badge>
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
