'use client';

import { useCallback, useEffect, useState } from 'react';
import { Copy, Edit3, Layers, Loader2, Plus, RefreshCw, ShieldAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  PLAN_FEATURE_KEYS,
  PLAN_FEATURE_LABELS,
  QUOTA_KEYS,
  QUOTA_LABELS,
  type LimitMode,
  type LimitSpec,
  type PlanFeatureKey,
  type QuotaKey,
} from '@/lib/entitlements/plans';

interface PlanRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  plan_type: 'commercial' | 'trial' | 'enterprise' | 'complimentary' | 'internal' | 'legacy';
  currency: string;
  price_monthly: string | null;
  price_quarterly: string | null;
  price_annual: string | null;
  custom_duration_days: number | null;
  trial_days: number | null;
  display_order: number;
  is_active: boolean;
  archived_at: string | null;
  version_number: number;
  limits: Record<QuotaKey, LimitSpec>;
  features: Record<PlanFeatureKey, boolean>;
  assigned_companies_count: number;
}

function defaultLimits(): Record<QuotaKey, LimitSpec> {
  const out = {} as Record<QuotaKey, LimitSpec>;
  for (const k of QUOTA_KEYS) {
    out[k] = { mode: 'limited', limit: 10 };
  }
  return out;
}

function defaultFeatures(): Record<PlanFeatureKey, boolean> {
  const out = {} as Record<PlanFeatureKey, boolean>;
  for (const f of PLAN_FEATURE_KEYS) {
    out[f] = true;
  }
  return out;
}

export default function AdminPlansPage() {
  const [plans, setPlans] = useState<PlanRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [modalMode, setModalMode] = useState<'create' | 'edit' | null>(null);
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [planType, setPlanType] = useState<PlanRow['plan_type']>('commercial');
  const [currency, setCurrency] = useState('INR');
  const [priceMonthly, setPriceMonthly] = useState('');
  const [priceQuarterly, setPriceQuarterly] = useState('');
  const [priceAnnual, setPriceAnnual] = useState('');
  const [trialDays, setTrialDays] = useState('14');
  const [limits, setLimits] = useState<Record<QuotaKey, LimitSpec>>(defaultLimits);
  const [features, setFeatures] = useState<Record<PlanFeatureKey, boolean>>(defaultFeatures);
  const [applyScope, setApplyScope] = useState<'new_only' | 'selected_companies' | 'next_renewal'>('new_only');
  const [changeNotes, setChangeNotes] = useState('');
  const [impactCount, setImpactCount] = useState<number>(0);
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/admin/plans', { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to load plans');
      setPlans(json.plans ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load plans');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function openCreate() {
    setModalMode('create');
    setEditingPlanId(null);
    setCode('');
    setName('');
    setDescription('');
    setPlanType('commercial');
    setCurrency('INR');
    setPriceMonthly('');
    setPriceQuarterly('');
    setPriceAnnual('');
    setTrialDays('14');
    setLimits(defaultLimits());
    setFeatures(defaultFeatures());
    setChangeNotes('');
    setImpactCount(0);
  }

  async function openEdit(plan: PlanRow) {
    setModalMode('edit');
    setEditingPlanId(plan.id);
    setCode(plan.code);
    setName(plan.name);
    setDescription(plan.description ?? '');
    setPlanType(plan.plan_type);
    setCurrency(plan.currency);
    setPriceMonthly(plan.price_monthly ?? '');
    setPriceQuarterly(plan.price_quarterly ?? '');
    setPriceAnnual(plan.price_annual ?? '');
    setTrialDays(plan.trial_days ? String(plan.trial_days) : '');
    setLimits(plan.limits);
    setFeatures(plan.features);
    setApplyScope('new_only');
    setChangeNotes('');
    setImpactCount(plan.assigned_companies_count);
    const res = await fetch(`/api/admin/plans/${plan.id}`, { cache: 'no-store' }).catch(() => null);
    if (res?.ok) {
      const impact = await res.json().catch(() => null);
      if (typeof impact?.affectedCount === 'number') setImpactCount(impact.affectedCount);
    }
  }

  async function handleDuplicate(plan: PlanRow) {
    setError(null);
    setNotice(null);
    const res = await fetch('/api/admin/plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'duplicate', sourcePlanId: plan.id }),
    });
    const json = await res.json();
    if (!res.ok) {
      setError(json.error || 'Duplicate failed');
      return;
    }
    setNotice(`Duplicated "${plan.name}".`);
    await load();
  }

  async function handleToggleStatus(plan: PlanRow) {
    const reason = window.prompt(
      `${plan.is_active ? 'Deactivate' : 'Activate'} plan "${plan.name}". Enter administrative reason:`
    );
    if (!reason?.trim()) return;
    const res = await fetch(`/api/admin/plans/${plan.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'status', isActive: !plan.is_active, reason }),
    });
    const json = await res.json();
    if (!res.ok) {
      setError(json.error || 'Failed to update status');
      return;
    }
    await load();
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const payload = {
        code,
        name,
        description,
        planType,
        currency,
        priceMonthly: priceMonthly ? Number(priceMonthly) : null,
        priceQuarterly: priceQuarterly ? Number(priceQuarterly) : null,
        priceAnnual: priceAnnual ? Number(priceAnnual) : null,
        trialDays: trialDays ? Number(trialDays) : null,
        limits,
        features,
        applyScope,
        changeNotes,
      };
      const res =
        modalMode === 'create'
          ? await fetch('/api/admin/plans', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            })
          : await fetch(`/api/admin/plans/${editingPlanId}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Save failed');
      setModalMode(null);
      setNotice(
        modalMode === 'create'
          ? `Created plan "${name}" (v1).`
          : `Saved plan "${name}" (v${json.versionNumber}).`
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Subscription Plans</h1>
          <p className="text-sm text-muted-foreground">
            Configure versioned plans, explicit resource quotas, and module entitlements.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            Refresh
          </Button>
          <Button size="sm" onClick={openCreate}>
            <Plus className="mr-1.5 h-3.5 w-3.5" />
            Create Plan
          </Button>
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

      {loading ? (
        <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading subscription plans...
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {plans.map((plan) => (
            <Card key={plan.id} className="flex flex-col justify-between">
              <CardHeader className="pb-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <CardTitle className="flex items-center gap-2 text-base">
                      <Layers className="h-4 w-4 text-muted-foreground" />
                      {plan.name}
                    </CardTitle>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      <code>{plan.code}</code> · v{plan.version_number} · {plan.plan_type}
                    </p>
                  </div>
                  <Badge variant={plan.is_active ? 'default' : 'secondary'}>
                    {plan.archived_at ? 'Archived' : plan.is_active ? 'Active' : 'Inactive'}
                  </Badge>
                </div>
              </CardHeader>
              <CardContent className="space-y-3 text-xs">
                {plan.description && (
                  <p className="text-muted-foreground">{plan.description}</p>
                )}
                <div className="grid grid-cols-3 gap-2 rounded border p-2 text-center">
                  <div>
                    <div className="text-muted-foreground">Monthly</div>
                    <div className="font-medium">
                      {plan.price_monthly ? `${plan.currency} ${plan.price_monthly}` : '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Quarterly</div>
                    <div className="font-medium">
                      {plan.price_quarterly ? `${plan.currency} ${plan.price_quarterly}` : '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Annual</div>
                    <div className="font-medium">
                      {plan.price_annual ? `${plan.currency} ${plan.price_annual}` : '—'}
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between text-muted-foreground">
                  <span>Assigned companies: {plan.assigned_companies_count}</span>
                  <span>
                    Features:{' '}
                    {Object.values(plan.features).filter(Boolean).length}/{PLAN_FEATURE_KEYS.length}
                  </span>
                </div>

                <div className="flex flex-wrap gap-1.5 pt-1">
                  <Button size="sm" variant="outline" onClick={() => void openEdit(plan)}>
                    <Edit3 className="mr-1 h-3 w-3" />
                    Edit Version
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => void handleDuplicate(plan)}>
                    <Copy className="mr-1 h-3 w-3" />
                    Duplicate
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void handleToggleStatus(plan)}>
                    {plan.is_active ? 'Deactivate' : 'Activate'}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {modalMode && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-lg border bg-background p-5 shadow-lg">
            <h2 className="text-base font-semibold">
              {modalMode === 'create' ? 'Create Subscription Plan' : `Edit Plan Version: ${name}`}
            </h2>

            {modalMode === 'edit' && (
              <div className="mt-2 rounded-md border bg-muted/40 p-2.5 text-xs">
                <strong>Impact preview:</strong> {impactCount} existing company assignment(s) use this plan. Choose how this new version applies below.
              </div>
            )}

            <form onSubmit={handleSubmit} className="mt-4 space-y-4">
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <Label htmlFor="planCode">Plan Code</Label>
                  <Input
                    id="planCode"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    disabled={modalMode === 'edit'}
                    placeholder="Enter plan code"
                    required
                  />
                </div>
                <div>
                  <Label htmlFor="planName">Plan Name</Label>
                  <Input
                    id="planName"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Enter plan name"
                    required
                  />
                </div>
                <div>
                  <Label htmlFor="planType">Plan Type</Label>
                  <select
                    id="planType"
                    className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
                    value={planType}
                    onChange={(e) => setPlanType(e.target.value as PlanRow['plan_type'])}
                    disabled={modalMode === 'edit'}
                  >
                    <option value="commercial">Commercial</option>
                    <option value="trial">Trial</option>
                    <option value="enterprise">Enterprise</option>
                    <option value="complimentary">Complimentary</option>
                    <option value="internal">Internal</option>
                  </select>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-4">
                <div>
                  <Label htmlFor="planCurrency">Currency</Label>
                  <Input id="planCurrency" value={currency} onChange={(e) => setCurrency(e.target.value)} />
                </div>
                <div>
                  <Label htmlFor="priceM">Monthly Price</Label>
                  <Input id="priceM" type="number" value={priceMonthly} onChange={(e) => setPriceMonthly(e.target.value)} />
                </div>
                <div>
                  <Label htmlFor="priceQ">Quarterly Price</Label>
                  <Input id="priceQ" type="number" value={priceQuarterly} onChange={(e) => setPriceQuarterly(e.target.value)} />
                </div>
                <div>
                  <Label htmlFor="priceA">Annual Price</Label>
                  <Input id="priceA" type="number" value={priceAnnual} onChange={(e) => setPriceAnnual(e.target.value)} />
                </div>
              </div>

              <div>
                <Label className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Resource Quotas
                </Label>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {QUOTA_KEYS.map((key) => {
                    const spec = limits[key];
                    return (
                      <div key={key} className="flex items-center justify-between gap-2 rounded border p-2 text-xs">
                        <span className="font-medium">{QUOTA_LABELS[key]}</span>
                        <div className="flex items-center gap-1.5">
                          <select
                            className="rounded border bg-background px-2 py-1 text-xs"
                            value={spec.mode}
                            onChange={(e) => {
                              const mode = e.target.value as LimitMode;
                              setLimits((prev) => ({
                                ...prev,
                                [key]: {
                                  mode,
                                  limit: mode === 'limited' ? (prev[key].limit || 10) : mode === 'disabled' ? 0 : null,
                                },
                              }));
                            }}
                          >
                            <option value="disabled">Disabled (0)</option>
                            <option value="limited">Limited</option>
                            <option value="unlimited">Unlimited</option>
                          </select>
                          {spec.mode === 'limited' && (
                            <Input
                              type="number"
                              min={1}
                              className="h-7 w-20 text-xs"
                              value={spec.limit ?? 1}
                              onChange={(e) => {
                                const val = Math.max(1, Number(e.target.value) || 1);
                                setLimits((prev) => ({
                                  ...prev,
                                  [key]: { mode: 'limited', limit: val },
                                }));
                              }}
                            />
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div>
                <Label className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Feature Entitlements
                </Label>
                <div className="mt-2 grid gap-1.5 sm:grid-cols-3">
                  {PLAN_FEATURE_KEYS.map((fk) => (
                    <label key={fk} className="flex items-center gap-2 rounded border px-2.5 py-1.5 text-xs">
                      <input
                        type="checkbox"
                        checked={features[fk] === true}
                        onChange={(e) =>
                          setFeatures((prev) => ({ ...prev, [fk]: e.target.checked }))
                        }
                      />
                      <span>{PLAN_FEATURE_LABELS[fk]}</span>
                    </label>
                  ))}
                </div>
              </div>

              {modalMode === 'edit' && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <Label htmlFor="applyScope">Apply Version Scope</Label>
                    <select
                      id="applyScope"
                      className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
                      value={applyScope}
                      onChange={(e) =>
                        setApplyScope(
                          e.target.value as 'new_only' | 'selected_companies' | 'next_renewal'
                        )
                      }
                    >
                      <option value="new_only">New subscriptions only</option>
                      <option value="next_renewal">Existing companies at next renewal</option>
                    </select>
                  </div>
                  <div>
                    <Label htmlFor="changeNotes">Change Notes / Reason (required)</Label>
                    <Textarea
                      id="changeNotes"
                      rows={2}
                      value={changeNotes}
                      onChange={(e) => setChangeNotes(e.target.value)}
                      required
                    />
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="outline" size="sm" onClick={() => setModalMode(null)}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={submitting}>
                  {submitting ? 'Saving...' : modalMode === 'create' ? 'Create Plan' : 'Save New Version'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
