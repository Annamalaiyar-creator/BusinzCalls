'use client';

import { useCallback, useEffect, useState } from 'react';
import { CreditCard, Loader2, Plus, RefreshCw, ShieldAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

interface SubscriptionRow {
  id: string;
  account_id: string;
  company_name: string;
  access_type: string;
  billing_cycle: string;
  status: string;
  subscription_reference: string | null;
  amount_received: string | null;
  currency: string;
  payment_date: string | null;
  payment_reference: string | null;
  starts_at: string;
  ends_at: string | null;
  notes: string | null;
  created_at: string;
  created_by_email: string | null;
}

interface CompanyOption {
  id: string;
  name: string;
  status: string;
  access_type: string;
}

export default function AdminSubscriptionsPage() {
  const [subscriptions, setSubscriptions] = useState<SubscriptionRow[]>([]);
  const [companies, setCompanies] = useState<CompanyOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);

  const [companyId, setCompanyId] = useState('');
  const [accessType, setAccessType] = useState<'paid' | 'complimentary' | 'internal'>('paid');
  const [billingCycle, setBillingCycle] = useState('monthly');
  const [subscriptionReference, setSubscriptionReference] = useState('');
  const [amountReceived, setAmountReceived] = useState('');
  const [currency, setCurrency] = useState('INR');
  const [paymentDate, setPaymentDate] = useState('');
  const [paymentReference, setPaymentReference] = useState('');
  const [startsAt, setStartsAt] = useState('');
  const [endsAt, setEndsAt] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/admin/subscriptions', { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to load subscriptions');
      setSubscriptions(json.subscriptions ?? []);
      setCompanies(json.companies ?? []);
      if (!companyId && json.companies?.[0]?.id) {
        setCompanyId(json.companies[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load subscriptions');
    } finally {
      setLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleActivate(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/admin/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyId,
          accessType,
          billingCycle,
          subscriptionReference: subscriptionReference || null,
          amountReceived: amountReceived ? Number(amountReceived) : null,
          currency,
          paymentDate: paymentDate ? new Date(paymentDate).toISOString() : null,
          paymentReference: paymentReference || null,
          startsAt: startsAt ? new Date(startsAt).toISOString() : undefined,
          endsAt: endsAt ? new Date(endsAt).toISOString() : undefined,
          notes,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Activation failed');
      setModalOpen(false);
      setNotes('');
      setSubscriptionReference('');
      setAmountReceived('');
      setPaymentReference('');
      setNotice('Manual subscription activated and recorded.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Activation failed');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Manual Subscriptions</h1>
          <p className="text-sm text-muted-foreground">
            Activate paid, complimentary, or internal access and track manual payment records.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            Refresh
          </Button>
          <Button size="sm" onClick={() => setModalOpen(true)}>
            <Plus className="mr-1.5 h-3.5 w-3.5" />
            Activate Subscription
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

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading subscription history...
            </div>
          ) : subscriptions.length === 0 ? (
            <div className="p-6 text-center text-sm text-muted-foreground">
              No manual subscription records yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Company</th>
                    <th className="px-4 py-2.5 font-medium">Access / Cycle</th>
                    <th className="px-4 py-2.5 font-medium">Reference</th>
                    <th className="px-4 py-2.5 font-medium">Amount</th>
                    <th className="px-4 py-2.5 font-medium">Period</th>
                    <th className="px-4 py-2.5 font-medium">Status</th>
                    <th className="px-4 py-2.5 font-medium">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {subscriptions.map((sub) => (
                    <tr key={sub.id} className="hover:bg-muted/20">
                      <td className="px-4 py-2.5 font-medium">{sub.company_name}</td>
                      <td className="px-4 py-2.5 text-xs">
                        <div className="capitalize">{sub.access_type}</div>
                        <div className="text-muted-foreground capitalize">{sub.billing_cycle}</div>
                      </td>
                      <td className="px-4 py-2.5 text-xs">
                        <div>{sub.subscription_reference || '—'}</div>
                        <div className="text-muted-foreground">{sub.payment_reference || ''}</div>
                      </td>
                      <td className="px-4 py-2.5 text-xs">
                        {sub.amount_received ? `${sub.currency} ${sub.amount_received}` : '—'}
                      </td>
                      <td className="px-4 py-2.5 text-xs">
                        <div>{sub.starts_at.slice(0, 10)}</div>
                        <div className="text-muted-foreground">
                          to {sub.ends_at ? sub.ends_at.slice(0, 10) : 'Open-ended'}
                        </div>
                      </td>
                      <td className="px-4 py-2.5">
                        <Badge variant={sub.status === 'active' ? 'default' : 'secondary'}>
                          {sub.status}
                        </Badge>
                      </td>
                      <td className="px-4 py-2.5 text-xs text-muted-foreground max-w-[240px] truncate">
                        {sub.notes || '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg border bg-background p-5 shadow-lg">
            <h2 className="flex items-center gap-2 text-base font-semibold">
              <CreditCard className="h-4 w-4" />
              Activate Manual Subscription
            </h2>
            <form onSubmit={handleActivate} className="mt-4 space-y-3">
              <div>
                <Label htmlFor="subCompany">Company</Label>
                <select
                  id="subCompany"
                  className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
                  value={companyId}
                  onChange={(e) => setCompanyId(e.target.value)}
                  required
                >
                  {companies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.status})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="subAccessType">Access Type</Label>
                  <select
                    id="subAccessType"
                    className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
                    value={accessType}
                    onChange={(e) => {
                      const v = e.target.value as 'paid' | 'complimentary' | 'internal';
                      setAccessType(v);
                      if (v === 'complimentary' || v === 'internal') setBillingCycle(v);
                    }}
                  >
                    <option value="paid">Paid Access</option>
                    <option value="complimentary">Complimentary</option>
                    <option value="internal">Internal Company</option>
                  </select>
                </div>
                <div>
                  <Label htmlFor="subCycle">Billing Cycle</Label>
                  <select
                    id="subCycle"
                    className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
                    value={billingCycle}
                    onChange={(e) => setBillingCycle(e.target.value)}
                  >
                    <option value="monthly">Monthly (30 days)</option>
                    <option value="quarterly">Quarterly (90 days)</option>
                    <option value="annual">Annual (365 days)</option>
                    <option value="custom">Custom Dates</option>
                    <option value="complimentary">Complimentary</option>
                    <option value="internal">Internal</option>
                  </select>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <Label htmlFor="subAmount">Amount Received</Label>
                  <Input
                    id="subAmount"
                    type="number"
                    step="0.01"
                    value={amountReceived}
                    onChange={(e) => setAmountReceived(e.target.value)}
                    placeholder="4999"
                  />
                </div>
                <div>
                  <Label htmlFor="subCurrency">Currency</Label>
                  <Input
                    id="subCurrency"
                    value={currency}
                    onChange={(e) => setCurrency(e.target.value)}
                  />
                </div>
                <div>
                  <Label htmlFor="subPayDate">Payment Date</Label>
                  <Input
                    id="subPayDate"
                    type="date"
                    value={paymentDate}
                    onChange={(e) => setPaymentDate(e.target.value)}
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="subRef">Subscription Reference</Label>
                  <Input
                    id="subRef"
                    value={subscriptionReference}
                    onChange={(e) => setSubscriptionReference(e.target.value)}
                    placeholder="SUB-2026-001"
                  />
                </div>
                <div>
                  <Label htmlFor="payRef">Payment Reference</Label>
                  <Input
                    id="payRef"
                    value={paymentReference}
                    onChange={(e) => setPaymentReference(e.target.value)}
                    placeholder="UTR / Invoice #"
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="subStart">Start Date (optional)</Label>
                  <Input
                    id="subStart"
                    type="datetime-local"
                    value={startsAt}
                    onChange={(e) => setStartsAt(e.target.value)}
                  />
                </div>
                <div>
                  <Label htmlFor="subEnd">End Date (required for custom)</Label>
                  <Input
                    id="subEnd"
                    type="datetime-local"
                    value={endsAt}
                    onChange={(e) => setEndsAt(e.target.value)}
                    required={billingCycle === 'custom'}
                  />
                </div>
              </div>

              <div>
                <Label htmlFor="subNotes">Administrative Notes (required)</Label>
                <Textarea
                  id="subNotes"
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Offline invoice / UPI transfer / renewal approval..."
                  required
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setModalOpen(false)}
                >
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={submitting}>
                  {submitting ? 'Activating...' : 'Activate'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
