'use client';

import Link from 'next/link';
import {
  COUNTRY_OPTIONS,
  CURRENCY_OPTIONS,
  TIMEZONE_OPTIONS,
  formatAccessTypeLabel,
  formatTrialDurationLabel,
  isValidEmailFormat,
  validateCountryPhone,
} from '@/lib/admin/display-format';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  Building2,
  Check,
  Copy,
  ExternalLink,
  Loader2,
  Plus,
  Search,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

interface CompanyRow {
  id: string;
  name: string;
  legal_name: string | null;
  default_currency: string;
  status: string;
  access_type: string;
  trial_days: number | null;
  trial_ends_at: string | null;
  created_at: string;
  owner_name: string | null;
  owner_email: string | null;
  owner_invitation_status: string;
  employee_count: number;
  connected_whatsapp_count: number;
}

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'trial', label: 'Trial' },
  { id: 'expired_trials', label: 'Expired Trials' },
  { id: 'suspended', label: 'Suspended' },
  { id: 'cancelled', label: 'Cancelled' },
  { id: 'pending_invites', label: 'Pending Invites' },
] as const;

export default function AdminCompaniesPage() {
  const [companies, setCompanies] = useState<CompanyRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<string>('all');
  const [search, setSearch] = useState('');

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [legalName, setLegalName] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [country, setCountry] = useState('India');
  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [defaultCurrency, setDefaultCurrency] = useState('INR');
  const [companyAddress, setCompanyAddress] = useState('');
  const [taxId, setTaxId] = useState('');
  const [ownerFullName, setOwnerFullName] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [ownerPhone, setOwnerPhone] = useState('');
  const [accessType, setAccessType] = useState<'free_trial' | 'paid' | 'complimentary' | 'internal'>('free_trial');
  const [trialPreset, setTrialPreset] = useState<string>('14');
  const [customTrialDays, setCustomTrialDays] = useState<number>(21);
  const [employeeLimit, setEmployeeLimit] = useState('10');
  const [waLimit, setWaLimit] = useState('3');
  const [aiAgentLimit, setAiAgentLimit] = useState('5');
  const [aiRequestLimit, setAiRequestLimit] = useState('10000');
  const [crmLimit, setCrmLimit] = useState('2');
  const [storageLimitMb, setStorageLimitMb] = useState('2048');

  // Created invite link dialog
  const [createdInviteUrl, setCreatedInviteUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const loadCompanies = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (filter !== 'all') params.set('status', filter);
      if (search.trim()) params.set('q', search.trim());
      const res = await fetch(`/api/admin/companies?${params.toString()}`, {
        cache: 'no-store',
      });
      const data = res.ok ? await res.json() : { companies: [] };
      setCompanies(Array.isArray(data.companies) ? data.companies : []);
    } finally {
      setLoading(false);
    }
  }, [filter, search]);

  useEffect(() => {
    const t = setTimeout(() => {
      void loadCompanies();
    }, 150);
    return () => clearTimeout(t);
  }, [loadCompanies]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (!isValidEmailFormat(ownerEmail)) {
      toast.error('Please enter a valid owner email address.');
      return;
    }
    if (contactEmail && !isValidEmailFormat(contactEmail)) {
      toast.error('Please enter a valid contact email address.');
      return;
    }
    const contactPhoneErr = validateCountryPhone(contactPhone, country);
    if (contactPhoneErr) {
      toast.error(contactPhoneErr);
      return;
    }
    const ownerPhoneErr = validateCountryPhone(ownerPhone, country);
    if (ownerPhoneErr) {
      toast.error(ownerPhoneErr);
      return;
    }
    setSaving(true);
    try {
      const trialDays =
        trialPreset === 'custom' ? customTrialDays : Number(trialPreset);
      const res = await fetch('/api/admin/companies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          legalName: legalName || null,
          contactEmail: contactEmail || ownerEmail,
          contactPhone: contactPhone || ownerPhone || null,
          country: country || null,
          timezone: timezone || null,
          defaultCurrency: defaultCurrency || 'INR',
          companyAddress: companyAddress || null,
          taxId: taxId || null,
          ownerFullName: ownerFullName || ownerEmail,
          ownerEmail,
          ownerPhone: ownerPhone || null,
          accessType,
          trialDays: accessType === 'free_trial' ? trialDays : null,
          configuredLimits: {
            employee_limit: Number(employeeLimit) || null,
            whatsapp_account_limit: Number(waLimit) || null,
            ai_agent_limit: Number(aiAgentLimit) || null,
            ai_request_limit: Number(aiRequestLimit) || null,
            crm_integration_limit: Number(crmLimit) || null,
            storage_limit_mb: Number(storageLimitMb) || null,
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Failed to create company');
        return;
      }
      toast.success(`Company "${data.company.name}" created with owner invitation`);
      setCreateOpen(false);
      setCreatedInviteUrl(data.invitationUrl);
      setName('');
      setLegalName('');
      setOwnerFullName('');
      setOwnerEmail('');
      await loadCompanies();
    } finally {
      setSaving(false);
    }
  };

  const copyInvite = async () => {
    if (!createdInviteUrl) return;
    await navigator.clipboard.writeText(createdInviteUrl);
    setCopied(true);
    toast.success('Owner invitation link copied');
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            <Building2 className="text-primary h-6 w-6" />
            Company Management
          </h1>
          <p className="text-muted-foreground text-sm">
            Create customer workspaces, onboard owners, and manage lifecycle status. Customer messages and credentials remain isolated.
          </p>
        </div>
        <Button onClick={() => setCreateOpen(true)} className="shrink-0">
          <Plus className="mr-1.5 h-4 w-4" />
          Create Company
        </Button>
      </div>

      {/* Filters & Search */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap gap-1.5">
          {FILTERS.map((f) => (
            <Button
              key={f.id}
              size="sm"
              variant={filter === f.id ? 'default' : 'outline'}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
            </Button>
          ))}
        </div>
        <div className="relative w-full lg:w-72">
          <Search className="text-muted-foreground absolute top-2.5 left-3 h-4 w-4" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search company, ID, or owner..."
            className="pl-9"
          />
        </div>
      </div>

      {/* Companies Table */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            Workspaces ({companies.length})
          </CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          {loading ? (
            <div className="flex justify-center py-10">
              <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
            </div>
          ) : companies.length === 0 ? (
            <p className="text-muted-foreground py-8 text-center text-sm">
              No companies match the selected filter.
            </p>
          ) : (
            <table className="w-full text-left text-sm">
              <thead className="text-muted-foreground border-b text-xs uppercase">
                <tr>
                  <th className="py-2 pr-4">Company</th>
                  <th className="py-2 pr-4">Owner & Invite</th>
                  <th className="py-2 pr-4">Status</th>
                  <th className="py-2 pr-4">Access / Trial</th>
                  <th className="py-2 pr-4">Employees</th>
                  <th className="py-2 pr-4">WhatsApp</th>
                  <th className="py-2 pr-4">Created</th>
                  <th className="py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {companies.map((c) => (
                  <tr key={c.id}>
                    <td className="py-3 pr-4">
                      <Link
                        href={`/admin/companies/${c.id}`}
                        className="font-medium hover:underline"
                      >
                        {c.name}
                      </Link>
                      <p className="text-muted-foreground font-mono text-[11px]">
                        {c.id.slice(0, 8)}...
                      </p>
                    </td>
                    <td className="py-3 pr-4">
                      <p className="text-xs font-medium">
                        {c.owner_name || c.owner_email || 'Unassigned'}
                      </p>
                      <div className="mt-0.5 flex items-center gap-1.5">
                        {c.owner_email && (
                          <span className="text-muted-foreground text-[11px]">
                            {c.owner_email}
                          </span>
                        )}
                        <Badge variant="outline" className="text-[10px] capitalize">
                          {c.owner_invitation_status}
                        </Badge>
                      </div>
                    </td>
                    <td className="py-3 pr-4">
                      <Badge
                        variant={
                          c.status === 'suspended' || c.status === 'cancelled'
                            ? 'destructive'
                            : 'secondary'
                        }
                        className="capitalize"
                      >
                        {c.status}
                      </Badge>
                    </td>
                    <td className="py-3 pr-4 text-xs">
                      <span>{formatAccessTypeLabel(c.access_type)}</span>
                      {c.access_type === 'free_trial' && c.trial_days ? (
                        <p className="text-muted-foreground text-[11px]">
                          {formatTrialDurationLabel(c.trial_days)}
                          {c.trial_ends_at
                            ? ` · Ends ${new Date(c.trial_ends_at).toLocaleDateString()}`
                            : ' · Pending acceptance'}
                        </p>
                      ) : c.trial_ends_at ? (
                        <p className="text-muted-foreground text-[11px]">
                          Ends {new Date(c.trial_ends_at).toLocaleDateString()}
                        </p>
                      ) : null}
                    </td>
                    <td className="py-3 pr-4">{c.employee_count}</td>
                    <td className="py-3 pr-4">{c.connected_whatsapp_count}</td>
                    <td className="text-muted-foreground py-3 pr-4 text-xs">
                      {new Date(c.created_at).toLocaleDateString()}
                    </td>
                    <td className="py-3 text-right">
                      <Link
                        href={`/admin/companies/${c.id}`}
                        className="text-primary inline-flex items-center gap-1 text-xs font-medium hover:underline"
                      >
                        Manage
                        <ExternalLink className="h-3 w-3" />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      {/* Create Company Modal */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Create Customer Company</DialogTitle>
            <DialogDescription>
              Provision an independent workspace and generate a single-use 72-hour Owner invitation link.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCreate} className="space-y-5">
            <div className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Company Details
              </h3>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>Company Name *</Label>
                  <Input value={name} onChange={(e) => setName(e.target.value)} required />
                </div>
                <div className="space-y-1">
                  <Label>Legal Company Name</Label>
                  <Input value={legalName} onChange={(e) => setLegalName(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label>Contact Email</Label>
                  <Input type="email" value={contactEmail} onChange={(e) => setContactEmail(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label>Contact Mobile</Label>
                  <Input value={contactPhone} onChange={(e) => setContactPhone(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label>Country</Label>
                  <select
                    className="border-input bg-background h-9 w-full rounded-md border px-2.5 text-sm"
                    value={country}
                    onChange={(e) => setCountry(e.target.value)}
                  >
                    {COUNTRY_OPTIONS.map((c) => (
                      <option key={c.code} value={c.name}>
                        {c.name} ({c.dialPrefix})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label>Timezone</Label>
                  <select
                    className="border-input bg-background h-9 w-full rounded-md border px-2.5 text-sm"
                    value={timezone}
                    onChange={(e) => setTimezone(e.target.value)}
                  >
                    {TIMEZONE_OPTIONS.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label>Default Currency</Label>
                  <select
                    className="border-input bg-background h-9 w-full rounded-md border px-2.5 text-sm"
                    value={defaultCurrency}
                    onChange={(e) => setDefaultCurrency(e.target.value)}
                  >
                    {CURRENCY_OPTIONS.map((cur) => (
                      <option key={cur} value={cur}>
                        {cur}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label>GSTIN / Tax ID</Label>
                  <Input value={taxId} onChange={(e) => setTaxId(e.target.value)} />
                </div>
              </div>
              <div className="space-y-1">
                <Label>Company Address</Label>
                <Input value={companyAddress} onChange={(e) => setCompanyAddress(e.target.value)} />
              </div>
            </div>

            <div className="space-y-3 border-t pt-4">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Company Owner Details
              </h3>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label>Owner Full Name *</Label>
                  <Input value={ownerFullName} onChange={(e) => setOwnerFullName(e.target.value)} required />
                </div>
                <div className="space-y-1">
                  <Label>Owner Email *</Label>
                  <Input type="email" value={ownerEmail} onChange={(e) => setOwnerEmail(e.target.value)} required />
                </div>
                <div className="space-y-1">
                  <Label>Owner Mobile</Label>
                  <Input value={ownerPhone} onChange={(e) => setOwnerPhone(e.target.value)} />
                </div>
              </div>
            </div>

            <div className="space-y-3 border-t pt-4">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Access & Trial Configuration
              </h3>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>Access Type</Label>
                  <Select
                    value={accessType}
                    onValueChange={(v) =>
                      setAccessType((v ?? 'free_trial') as 'free_trial' | 'paid' | 'complimentary' | 'internal')
                    }
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="free_trial">Free Trial</SelectItem>
                      <SelectItem value="paid">Paid / Manual Access</SelectItem>
                      <SelectItem value="complimentary">Complimentary Access</SelectItem>
                      <SelectItem value="internal">Internal Company Account</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {accessType === 'free_trial' && (
                  <div className="space-y-1">
                    <Label>Initial Trial Duration</Label>
                    <div className="flex gap-2">
                      <Select
                        value={trialPreset}
                        onValueChange={(v) => setTrialPreset(v ?? '14')}
                      >
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="7">7 Days</SelectItem>
                          <SelectItem value="14">14 Days</SelectItem>
                          <SelectItem value="30">30 Days</SelectItem>
                          <SelectItem value="custom">Custom</SelectItem>
                        </SelectContent>
                      </Select>
                      {trialPreset === 'custom' && (
                        <Input
                          type="number"
                          min={1}
                          max={365}
                          value={customTrialDays}
                          onChange={(e) => setCustomTrialDays(Number(e.target.value) || 14)}
                          className="w-24"
                        />
                      )}
                    </div>
                  </div>
                )}
              </div>
              <p className="text-muted-foreground text-[11px]">
                Trial period starts when the invited owner accepts their invitation unless otherwise configured.
              </p>
            </div>

            <div className="space-y-3 border-t pt-4">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Initial Configured Limits (Entitlement Structure)
              </h3>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label className="text-xs">Employee Limit</Label>
                  <Input type="number" value={employeeLimit} onChange={(e) => setEmployeeLimit(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">WhatsApp Accounts</Label>
                  <Input type="number" value={waLimit} onChange={(e) => setWaLimit(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">AI Agents</Label>
                  <Input type="number" value={aiAgentLimit} onChange={(e) => setAiAgentLimit(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">AI Requests / mo</Label>
                  <Input type="number" value={aiRequestLimit} onChange={(e) => setAiRequestLimit(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">CRM Integrations</Label>
                  <Input type="number" value={crmLimit} onChange={(e) => setCrmLimit(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Storage Limit (MB)</Label>
                  <Input type="number" value={storageLimitMb} onChange={(e) => setStorageLimitMb(e.target.value)} />
                </div>
              </div>
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={saving}>
                {saving && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                Create Company & Generate Owner Invite
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* One-time Owner Invitation Link Dialog */}
      <Dialog
        open={Boolean(createdInviteUrl)}
        onOpenChange={(v) => {
          if (!v) setCreatedInviteUrl(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Owner Invitation Ready (Single-Use · 72h)</DialogTitle>
            <DialogDescription>
              Share this link securely with the company owner. Only its SHA-256 hash is stored in the database.
            </DialogDescription>
          </DialogHeader>
          <div className="bg-muted flex items-center gap-2 rounded-md border p-3">
            <code className="flex-1 break-all text-xs">{createdInviteUrl}</code>
            <Button size="sm" variant="outline" onClick={copyInvite}>
              {copied ? <Check className="h-4 w-4 text-emerald-600" /> : <Copy className="h-4 w-4" />}
            </Button>
          </div>
          <DialogFooter>
            <Button onClick={() => setCreatedInviteUrl(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
