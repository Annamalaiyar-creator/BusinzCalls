'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Bell, Clock, Loader2, RefreshCw, Search, ShieldAlert } from 'lucide-react';
import { formatEffectiveStateLabel } from '@/lib/admin/display-format';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

interface TrialRow {
  id: string;
  name: string;
  timezone: string | null;
  owner_email: string | null;
  owner_name: string | null;
  employee_count: number;
  whatsapp_count: number;
  entitlement: {
    effectiveState: string;
    accessType: string;
    trialStartsAt: string | null;
    trialEndsAt: string | null;
    trialGraceDays: number;
    trialGraceEndsAt: string | null;
    daysRemaining: number | null;
    graceDaysRemaining: number | null;
    expiryBehavior: 'read_only' | 'blocked';
    lifecycleVersion: number;
  };
}

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'pending_activation', label: 'Pending Activation' },
  { id: 'trial_active', label: 'Active Trials' },
  { id: 'expiring_soon', label: 'Expiring Soon' },
  { id: 'grace_period', label: 'Grace Period' },
  { id: 'expired', label: 'Expired' },
  { id: 'converted', label: 'Converted' },
  { id: 'suspended', label: 'Suspended' },
];

type ActionType =
  | 'start_trial'
  | 'extend_trial'
  | 'set_expiry'
  | 'grant_grace'
  | 'end_trial_early'
  | 'convert_paid'
  | 'convert_complimentary'
  | 'suspend'
  | 'reactivate';

function formatDateTz(iso: string | null, tz: string | null) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: tz || 'Asia/Kolkata',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

function stateBadgeVariant(state: string): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (state === 'suspended' || state === 'cancelled' || state === 'trial_expired' || state === 'subscription_expired') {
    return 'destructive';
  }
  if (state === 'paid_active' || state === 'complimentary' || state === 'internal') {
    return 'default';
  }
  if (state === 'trial_expiring_soon' || state === 'trial_grace_period') {
    return 'outline';
  }
  return 'secondary';
}

export default function AdminTrialsPage() {
  const [trials, setTrials] = useState<TrialRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [selected, setSelected] = useState<TrialRow | null>(null);
  const [action, setAction] = useState<ActionType>('extend_trial');
  const [reason, setReason] = useState('');
  const [daysInput, setDaysInput] = useState('7');
  const [customDate, setCustomDate] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [notifying, setNotifying] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set('q', search.trim());
      if (filter !== 'all') params.set('filter', filter);
      const res = await fetch(`/api/admin/trials?${params.toString()}`, {
        cache: 'no-store',
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to load trials');
      setTrials(json.trials ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load trials');
    } finally {
      setLoading(false);
    }
  }, [search, filter]);

  useEffect(() => {
    void load();
  }, [load]);

  function openAction(row: TrialRow, defaultAction: ActionType) {
    setSelected(row);
    setAction(defaultAction);
    setReason('');
    setDaysInput('7');
    setCustomDate('');
    setError(null);
  }

  async function handleRunNotifications() {
    setNotifying(true);
    setNotice(null);
    setError(null);
    try {
      const res = await fetch('/api/admin/trials/notifications', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Notification check failed');
      setNotice(
        `Checked ${json.checked} trial(s); dispatched ${json.dispatched} new notification(s).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to run notifications');
    } finally {
      setNotifying(false);
    }
  }

  async function handleSubmitAction(e: React.FormEvent) {
    e.preventDefault();
    if (!selected) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const payload: Record<string, unknown> = {
        companyId: selected.id,
        action,
        reason,
        expectedVersion: selected.entitlement.lifecycleVersion,
      };
      const daysNum = Math.max(1, Number(daysInput) || 7);
      if (action === 'start_trial') payload.trialDays = daysNum;
      if (action === 'extend_trial') payload.extendDays = daysNum;
      if (action === 'grant_grace') payload.graceDays = daysNum;
      if (action === 'set_expiry' && customDate) {
        payload.customEndsAt = new Date(customDate).toISOString();
      }

      const res = await fetch('/api/admin/trials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Action failed');
      setSelected(null);
      setNotice(`Updated ${selected.name} (${action.replace(/_/g, ' ')}).`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Trial Lifecycle</h1>
          <p className="text-sm text-muted-foreground">
            Manage pending activations, active trials, grace periods, and conversions.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleRunNotifications}
            disabled={notifying}
          >
            <Bell className="mr-1.5 h-3.5 w-3.5" />
            {notifying ? 'Checking...' : 'Check Notifications'}
          </Button>
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            Refresh
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1 max-w-sm">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search company or owner..."
            className="pl-8"
          />
        </div>
        <div className="flex flex-wrap gap-1.5">
          {FILTERS.map((f) => (
            <Button
              key={f.id}
              type="button"
              size="sm"
              variant={filter === f.id ? 'default' : 'outline'}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
            </Button>
          ))}
        </div>
      </div>

      {notice && (
        <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      )}
      {error && (
        <div className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading trials...
            </div>
          ) : trials.length === 0 ? (
            <div className="p-6 text-center text-sm text-muted-foreground">
              No companies match the current filter.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Company</th>
                    <th className="px-4 py-2.5 font-medium">Owner</th>
                    <th className="px-4 py-2.5 font-medium">Trial Start</th>
                    <th className="px-4 py-2.5 font-medium">Trial Expiry</th>
                    <th className="px-4 py-2.5 font-medium">Remaining</th>
                    <th className="px-4 py-2.5 font-medium">Grace</th>
                    <th className="px-4 py-2.5 font-medium">Status</th>
                    <th className="px-4 py-2.5 font-medium">Usage</th>
                    <th className="px-4 py-2.5 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {trials.map((row) => {
                    const ent = row.entitlement;
                    return (
                      <tr key={row.id} className="hover:bg-muted/20">
                        <td className="px-4 py-2.5 font-medium">
                          <Link href={`/admin/companies/${row.id}`} className="hover:underline">
                            {row.name}
                          </Link>
                          <div className="text-[11px] text-muted-foreground">
                            {row.timezone || 'Asia/Kolkata'} · {ent.expiryBehavior}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 text-xs">
                          <div>{row.owner_name || 'Pending'}</div>
                          <div className="text-muted-foreground">{row.owner_email || '—'}</div>
                        </td>
                        <td className="px-4 py-2.5 text-xs">
                          {formatDateTz(ent.trialStartsAt, row.timezone)}
                        </td>
                        <td className="px-4 py-2.5 text-xs">
                          {formatDateTz(ent.trialEndsAt, row.timezone)}
                        </td>
                        <td className="px-4 py-2.5 text-xs">
                          {ent.daysRemaining !== null ? `${ent.daysRemaining}d` : '—'}
                        </td>
                        <td className="px-4 py-2.5 text-xs">
                          {ent.trialGraceDays > 0 ? `${ent.trialGraceDays}d` : '—'}
                        </td>
                        <td className="px-4 py-2.5">
                          <Badge variant={stateBadgeVariant(ent.effectiveState)}>
                            {formatEffectiveStateLabel(ent.effectiveState)}
                          </Badge>
                        </td>
                        <td className="px-4 py-2.5 text-xs text-muted-foreground">
                          {row.employee_count} emp · {row.whatsapp_count} WA
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              openAction(
                                row,
                                ent.effectiveState === 'pending_activation'
                                  ? 'start_trial'
                                  : 'extend_trial'
                              )
                            }
                          >
                            <Clock className="mr-1 h-3.5 w-3.5" />
                            Manage
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {selected && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-lg border bg-background p-5 shadow-lg">
            <h2 className="text-base font-semibold">Manage Trial: {selected.name}</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Current state: {formatEffectiveStateLabel(selected.entitlement.effectiveState)}
            </p>
            <form onSubmit={handleSubmitAction} className="mt-4 space-y-3">
              <div>
                <Label htmlFor="trialAction">Action</Label>
                <select
                  id="trialAction"
                  className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
                  value={action}
                  onChange={(e) => setAction(e.target.value as ActionType)}
                >
                  <option value="start_trial">Start Trial Manually</option>
                  <option value="extend_trial">Extend Trial</option>
                  <option value="set_expiry">Set Custom Expiry Date</option>
                  <option value="grant_grace">Grant Grace Period</option>
                  <option value="end_trial_early">End Trial Early</option>
                  <option value="convert_paid">Convert to Paid Access</option>
                  <option value="convert_complimentary">Convert to Complimentary</option>
                  <option value="suspend">Suspend Company Access</option>
                  <option value="reactivate">Reactivate Company Access</option>
                </select>
              </div>

              {(action === 'start_trial' || action === 'extend_trial' || action === 'grant_grace') && (
                <div>
                  <Label htmlFor="daysInput">
                    {action === 'grant_grace' ? 'Grace Days' : 'Days'}
                  </Label>
                  <Input
                    id="daysInput"
                    type="number"
                    min={1}
                    max={365}
                    value={daysInput}
                    onChange={(e) => setDaysInput(e.target.value)}
                  />
                </div>
              )}

              {(action === 'set_expiry' || action === 'convert_paid') && (
                <div>
                  <Label htmlFor="customDate">
                    {action === 'convert_paid' ? 'Subscription End Date (optional)' : 'New Expiry Date'}
                  </Label>
                  <Input
                    id="customDate"
                    type="datetime-local"
                    value={customDate}
                    onChange={(e) => setCustomDate(e.target.value)}
                    required={action === 'set_expiry'}
                  />
                </div>
              )}

              <div>
                <Label htmlFor="trialReason">Administrative Reason (required)</Label>
                <Textarea
                  id="trialReason"
                  rows={2}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Recorded in platform audit log..."
                  required
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setSelected(null)}
                >
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={submitting}>
                  {submitting ? 'Saving...' : 'Confirm Action'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
