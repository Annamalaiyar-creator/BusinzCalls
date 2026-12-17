'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  ArrowLeft,
  Bot,
  Building2,
  Check,
  Copy,
  History,
  Layers,
  Loader2,
  Mail,
  PauseOctagon,
  Pencil,
  PhoneCall,
  PlayCircle,
  PlugZap,
  RefreshCw,
  ShieldAlert,
  Trash2,
  UserCheck,
  Users,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  COUNTRY_OPTIONS,
  CURRENCY_OPTIONS,
  TIMEZONE_OPTIONS,
  formatAccessTypeLabel,
  formatStorageMb,
  formatTrialDurationLabel,
  isValidEmailFormat,
  validateCountryPhone,
} from '@/lib/admin/display-format';
import { CompanyEntitlementsSection } from '@/components/admin/company-entitlements-section';

interface CompanyDetail {
  company: {
    id: string;
    name: string;
    legal_name: string | null;
    contact_email: string | null;
    contact_phone: string | null;
    country: string | null;
    timezone: string | null;
    default_currency: string;
    company_address: string | null;
    tax_id: string | null;
    status: string;
    access_type: string;
    trial_days: number | null;
    trial_ends_at: string | null;
    suspension_reason: string | null;
    configured_limits: Record<string, unknown>;
    owner_user_id: string | null;
    created_at: string;
  };
  counts: {
    user_count: number;
    employee_count: number;
    whatsapp_count: number;
    connected_whatsapp_count: number;
    ai_agent_count: number;
    integration_count: number;
  };
  owner: { user_id: string; full_name: string | null; email: string | null } | null;
  invitations: Array<{
    id: string;
    email: string;
    role: string;
    expires_at: string;
    redeemed_at?: string | null;
    invitee_name?: string | null;
    invitee_phone?: string | null;
    accepted_at: string | null;
    revoked_at: string | null;
    created_at: string;
  }>;
  members: Array<{
    user_id: string;
    role: string;
    full_name: string | null;
    email: string | null;
  }>;
  auditLogs: Array<{
    id: string;
    admin_email: string | null;
    action: string;
    created_at: string;
  }>;
}

export default function AdminCompanyDetailPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const [detail, setDetail] = useState<CompanyDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [newOwnerId, setNewOwnerId] = useState('');
  const [editCompanyOpen, setEditCompanyOpen] = useState(false);
  const [editName, setEditName] = useState('');
  const [editLegalName, setEditLegalName] = useState('');
  const [editContactEmail, setEditContactEmail] = useState('');
  const [editContactPhone, setEditContactPhone] = useState('');
  const [editCountry, setEditCountry] = useState('India');
  const [editTimezone, setEditTimezone] = useState('Asia/Kolkata');
  const [editCurrency, setEditCurrency] = useState('INR');
  const [editAddress, setEditAddress] = useState('');
  const [editTaxId, setEditTaxId] = useState('');
  const [editOwnerOpen, setEditOwnerOpen] = useState(false);
  const [pendingOwnerName, setPendingOwnerName] = useState('');
  const [pendingOwnerEmail, setPendingOwnerEmail] = useState('');
  const [pendingOwnerPhone, setPendingOwnerPhone] = useState('');
  const [pendingOwnerReason, setPendingOwnerReason] = useState('');
  const [activeTab, setActiveTab] = useState<'overview' | 'plans' | 'activity'>('overview');
  const [idCopied, setIdCopied] = useState(false);

  const loadDetail = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/admin/companies/${companyId}`, {
        cache: 'no-store',
      });
      if (res.ok) {
        setDetail(await res.json());
      }
    } finally {
      setLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  const runAction = async (
    action: string,
    extra?: Record<string, unknown>
  ) => {
    setBusy(true);
    try {
      const res = await fetch(`/api/admin/companies/${companyId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, reason, ...extra }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || `Failed to run ${action}`);
        return;
      }
      if (data.invitationUrl) {
        setInviteLink(data.invitationUrl);
      }
      toast.success(`Action "${action}" completed`);
      setReason('');
      await loadDetail();
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
      </div>
    );
  }

  if (!detail) {
    return (
      <Card className="mx-auto max-w-lg">
        <CardContent className="py-10 text-center text-sm">
          Company not found.
        </CardContent>
      </Card>
    );
  }

  const handleSaveCompany = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (editContactEmail && !isValidEmailFormat(editContactEmail)) {
      toast.error('Invalid contact email format.');
      return;
    }
    const phoneErr = validateCountryPhone(editContactPhone, editCountry);
    if (phoneErr) {
      toast.error(phoneErr);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/admin/companies/${companyId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: editName,
          legalName: editLegalName || null,
          contactEmail: editContactEmail || null,
          contactPhone: editContactPhone || null,
          country: editCountry || null,
          timezone: editTimezone || null,
          defaultCurrency: editCurrency || 'INR',
          companyAddress: editAddress || null,
          taxId: editTaxId || null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Failed to update company');
        return;
      }
      toast.success('Company details updated');
      setEditCompanyOpen(false);
      await loadDetail();
    } finally {
      setBusy(false);
    }
  };

  const handleSavePendingOwner = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!isValidEmailFormat(pendingOwnerEmail)) {
      toast.error('Valid owner email is required.');
      return;
    }
    const phoneErr = validateCountryPhone(pendingOwnerPhone, company.country || 'India');
    if (phoneErr) {
      toast.error(phoneErr);
      return;
    }
    if (!pendingOwnerReason.trim()) {
      toast.error('Administrative reason is required.');
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/admin/companies/${companyId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update_pending_owner',
          ownerFullName: pendingOwnerName,
          ownerEmail: pendingOwnerEmail,
          ownerPhone: pendingOwnerPhone || null,
          reason: pendingOwnerReason.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Failed to update pending owner');
        return;
      }
      if (data.invitationUrl) {
        setInviteLink(data.invitationUrl);
      }
      toast.success(
        data.emailChanged
          ? 'Pending owner updated and new invitation generated'
          : 'Pending owner details updated'
      );
      setEditOwnerOpen(false);
      setPendingOwnerReason('');
      await loadDetail();
    } finally {
      setBusy(false);
    }
  };

  const { company, counts, owner, invitations, members, auditLogs } = detail;
  const latestPendingOwnerInvite = invitations.find(
    (inv) =>
      inv.role === 'owner' &&
      !inv.revoked_at &&
      !inv.accepted_at &&
      !inv.redeemed_at &&
      new Date(inv.expires_at).getTime() > Date.now()
  );
  const transferableMembers = members.filter((m) => m.user_id !== company.owner_user_id);
  const configuredStorageLimit =
    typeof company.configured_limits?.storage_limit_mb === 'number'
      ? company.configured_limits.storage_limit_mb
      : null;

  const kpiCards = [
    { label: 'Users', val: counts.user_count, icon: Users },
    { label: 'Employees', val: counts.employee_count, icon: UserCheck },
    { label: 'WhatsApp Total', val: counts.whatsapp_count, icon: PhoneCall },
    { label: 'Connected', val: counts.connected_whatsapp_count, icon: PhoneCall },
    { label: 'AI Agents', val: counts.ai_agent_count, icon: Bot },
    { label: 'Integrations', val: counts.integration_count, icon: PlugZap },
  ];

  const statusTone =
    company.status === 'active'
      ? 'bg-emerald-500/10 text-emerald-700 ring-emerald-500/20'
      : company.status === 'trial'
        ? 'bg-amber-500/10 text-amber-700 ring-amber-500/20'
        : 'bg-rose-500/10 text-rose-700 ring-rose-500/20';

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      {/* Top Breadcrumb + Hero Header Card */}
      <div className="space-y-3">
        <Link
          href="/admin/companies"
          className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-xs font-medium transition-colors"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to Companies
        </Link>

        <Card className="border-border/70 overflow-hidden shadow-xs">
          <CardContent className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-4">
              <div className="bg-primary/10 text-primary ring-primary/20 flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl text-base font-bold uppercase ring-1">
                {company.name.slice(0, 2)}
              </div>
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">
                    {company.name}
                  </h1>
                  <span
                    className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold capitalize ring-1 ${statusTone}`}
                  >
                    {company.status}
                  </span>
                  <Badge variant="outline" className="rounded-full text-xs font-medium">
                    {formatAccessTypeLabel(company.access_type)}
                  </Badge>
                  {company.access_type === 'free_trial' && company.trial_days ? (
                    <Badge variant="secondary" className="rounded-full text-xs">
                      {formatTrialDurationLabel(company.trial_days)}
                    </Badge>
                  ) : null}
                </div>
                <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-mono">{company.id}</span>
                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard.writeText(company.id);
                      setIdCopied(true);
                      setTimeout(() => setIdCopied(false), 1500);
                    }}
                    className="hover:text-foreground inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-muted"
                    title="Copy Company ID"
                  >
                    {idCopied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                  </button>
                  {owner && (
                    <>
                      <span>·</span>
                      <span>
                        Owner: <strong className="text-foreground font-medium">{owner.full_name || owner.email}</strong>
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                className="rounded-xl"
                onClick={() => {
                  setEditName(company.name);
                  setEditLegalName(company.legal_name ?? '');
                  setEditContactEmail(company.contact_email ?? '');
                  setEditContactPhone(company.contact_phone ?? '');
                  setEditCountry(company.country ?? 'India');
                  setEditTimezone(company.timezone ?? 'Asia/Kolkata');
                  setEditCurrency(company.default_currency ?? 'INR');
                  setEditAddress(company.company_address ?? '');
                  setEditTaxId(company.tax_id ?? '');
                  setEditCompanyOpen((v) => !v);
                  setActiveTab('overview');
                }}
              >
                <Pencil className="mr-1.5 h-3.5 w-3.5" />
                {editCompanyOpen ? 'Close Edit' : 'Edit Company'}
              </Button>
              {!company.owner_user_id && (
                <Button
                  size="sm"
                  variant="outline"
                  className="rounded-xl"
                  onClick={() => {
                    setPendingOwnerName(latestPendingOwnerInvite?.invitee_name ?? '');
                    setPendingOwnerEmail(latestPendingOwnerInvite?.email ?? company.contact_email ?? '');
                    setPendingOwnerPhone(latestPendingOwnerInvite?.invitee_phone ?? '');
                    setEditOwnerOpen((v) => !v);
                    setActiveTab('overview');
                  }}
                >
                  {editOwnerOpen ? 'Close Owner Edit' : 'Edit Pending Owner'}
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Resource KPI Strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {kpiCards.map(({ label, val, icon: Icon }) => (
          <Card key={label} className="border-border/70 shadow-2xs">
            <CardContent className="flex items-center justify-between p-4">
              <div>
                <p className="text-muted-foreground text-xs font-medium">{label}</p>
                <p className="mt-1 text-2xl font-semibold tracking-tight">{val}</p>
              </div>
              <div className="bg-muted text-muted-foreground flex h-9 w-9 items-center justify-center rounded-xl">
                <Icon className="h-4 w-4" />
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Section Tabs */}
      <div className="bg-muted/60 border-border/60 inline-flex flex-wrap gap-1 rounded-xl border p-1">
        {[
          { id: 'overview' as const, label: 'Overview & Actions', icon: Building2 },
          { id: 'plans' as const, label: 'Plans & Quotas', icon: Layers },
          { id: 'activity' as const, label: `Invitations & Audit (${invitations.length + auditLogs.length})`, icon: History },
        ].map((tab) => {
          const TabIcon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-1.5 text-xs font-medium transition-all ${
                isActive
                  ? 'bg-background text-foreground shadow-2xs ring-1 ring-border/60'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <TabIcon className="h-3.5 w-3.5" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {activeTab === 'overview' && (
        <div className="grid gap-6 lg:grid-cols-12">
          {/* Company & Owner Profile */}
          <Card className="border-border/70 shadow-xs lg:col-span-7">
            <CardHeader className="border-border/50 border-b pb-4">
              <CardTitle className="text-base font-semibold">Company & Owner Profile</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4 pt-5 text-sm">
              {editCompanyOpen && (
                <form onSubmit={handleSaveCompany} className="bg-muted/30 space-y-3 rounded-xl border p-4 text-xs">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label className="text-xs">Company Name *</Label>
                      <Input value={editName} onChange={(e) => setEditName(e.target.value)} required />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Legal Name</Label>
                      <Input value={editLegalName} onChange={(e) => setEditLegalName(e.target.value)} />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Contact Email</Label>
                      <Input type="email" value={editContactEmail} onChange={(e) => setEditContactEmail(e.target.value)} />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Contact Mobile</Label>
                      <Input value={editContactPhone} onChange={(e) => setEditContactPhone(e.target.value)} />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Country</Label>
                      <select
                        className="border-input bg-background h-9 w-full rounded-md border px-2.5 text-xs"
                        value={editCountry}
                        onChange={(e) => setEditCountry(e.target.value)}
                      >
                        {COUNTRY_OPTIONS.map((c) => (
                          <option key={c.code} value={c.name}>{c.name}</option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Timezone</Label>
                      <select
                        className="border-input bg-background h-9 w-full rounded-md border px-2.5 text-xs"
                        value={editTimezone}
                        onChange={(e) => setEditTimezone(e.target.value)}
                      >
                        {TIMEZONE_OPTIONS.map((tz) => (
                          <option key={tz} value={tz}>{tz}</option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Currency</Label>
                      <select
                        className="border-input bg-background h-9 w-full rounded-md border px-2.5 text-xs"
                        value={editCurrency}
                        onChange={(e) => setEditCurrency(e.target.value)}
                      >
                        {CURRENCY_OPTIONS.map((cur) => (
                          <option key={cur} value={cur}>{cur}</option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">GSTIN / Tax ID</Label>
                      <Input value={editTaxId} onChange={(e) => setEditTaxId(e.target.value)} />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Address</Label>
                    <Input value={editAddress} onChange={(e) => setEditAddress(e.target.value)} />
                  </div>
                  <div className="flex justify-end gap-2 pt-1">
                    <Button type="button" size="sm" variant="ghost" onClick={() => setEditCompanyOpen(false)}>
                      Cancel
                    </Button>
                    <Button type="submit" size="sm" disabled={busy}>
                      Save Company
                    </Button>
                  </div>
                </form>
              )}

              {editOwnerOpen && !company.owner_user_id && (
                <form onSubmit={handleSavePendingOwner} className="bg-muted/30 space-y-3 rounded-xl border p-4 text-xs">
                  <p className="font-semibold">Edit Pending Owner (Revokes previous invite if email changes)</p>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="space-y-1">
                      <Label className="text-xs">Owner Name *</Label>
                      <Input value={pendingOwnerName} onChange={(e) => setPendingOwnerName(e.target.value)} required />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Owner Email *</Label>
                      <Input type="email" value={pendingOwnerEmail} onChange={(e) => setPendingOwnerEmail(e.target.value)} required />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Owner Mobile</Label>
                      <Input value={pendingOwnerPhone} onChange={(e) => setPendingOwnerPhone(e.target.value)} />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Administrative Reason *</Label>
                    <Input
                      value={pendingOwnerReason}
                      onChange={(e) => setPendingOwnerReason(e.target.value)}
                      placeholder="Reason for updating pending owner..."
                      required
                    />
                  </div>
                  <div className="flex justify-end gap-2 pt-1">
                    <Button type="button" size="sm" variant="ghost" onClick={() => setEditOwnerOpen(false)}>
                      Cancel
                    </Button>
                    <Button type="submit" size="sm" disabled={busy}>
                      Save & Update Invite
                    </Button>
                  </div>
                </form>
              )}

              <dl className="divide-border/50 divide-y">
                {[
                  ['Legal Name', company.legal_name || '—'],
                  ['Contact', `${company.contact_email || '—'} · ${company.contact_phone || '—'}`],
                  ['Region & Currency', `${company.country || '—'} · ${company.timezone || '—'} · ${company.default_currency || 'INR'}`],
                  ['Address', company.company_address || '—'],
                  ['GSTIN / Tax ID', company.tax_id || '—'],
                  ['Storage Limit', formatStorageMb(configuredStorageLimit)],
                  [
                    'Owner',
                    owner
                      ? `${owner.full_name || owner.email} (${owner.email})`
                      : 'Pending invitation acceptance',
                  ],
                  ...(company.trial_ends_at
                    ? [['Trial Ends', new Date(company.trial_ends_at).toLocaleString()]]
                    : []),
                ].map(([label, value]) => (
                  <div key={label} className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-[160px_1fr] sm:gap-6">
                    <dt className="text-muted-foreground text-xs font-medium sm:text-sm">{label}</dt>
                    <dd className="text-foreground break-words font-medium sm:text-right">{value}</dd>
                  </div>
                ))}
              </dl>

              {company.suspension_reason && (
                <div className="rounded-xl bg-rose-500/10 p-3 text-xs text-rose-700 ring-1 ring-rose-500/20">
                  <strong>Suspension reason:</strong> {company.suspension_reason}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Lifecycle & Invitation Actions */}
          <Card className="border-border/70 shadow-xs lg:col-span-5">
            <CardHeader className="border-border/50 border-b pb-4">
              <CardTitle className="flex items-center gap-2 text-base font-semibold">
                <ShieldAlert className="text-primary h-4 w-4" />
                Administrative Controls
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-5 pt-5">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">
                  Audit Reason <span className="text-muted-foreground font-normal">(required for lifecycle & ownership actions)</span>
                </Label>
                <Input
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Enter reason for audit log..."
                  className="rounded-xl"
                />
              </div>

              {!company.owner_user_id && (
                <div className="bg-muted/30 space-y-2.5 rounded-xl border p-3.5">
                  <p className="text-xs font-semibold">Owner Onboarding</p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      className="rounded-lg"
                      disabled={busy}
                      onClick={() => runAction('resend_invitation')}
                    >
                      <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                      Regenerate Owner Invite
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="rounded-lg"
                      disabled={busy || !reason.trim()}
                      onClick={() => runAction('revoke_invitation')}
                    >
                      Revoke Pending Invite
                    </Button>
                  </div>
                </div>
              )}

              {inviteLink && (
                <div className="bg-emerald-500/5 border-emerald-500/20 flex items-center gap-2 rounded-xl border p-3">
                  <code className="flex-1 break-all text-xs">{inviteLink}</code>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      await navigator.clipboard.writeText(inviteLink);
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    }}
                  >
                    {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                  </Button>
                </div>
              )}

              {transferableMembers.length > 0 && (
                <div className="space-y-2 border-t pt-4">
                  <Label className="text-xs font-semibold">Transfer Company Ownership</Label>
                  <div className="flex gap-2">
                    <select
                      className="border-input bg-background flex-1 rounded-xl border px-2.5 py-1.5 text-xs"
                      value={newOwnerId}
                      onChange={(e) => setNewOwnerId(e.target.value)}
                    >
                      <option value="">Select active company member...</option>
                      {transferableMembers.map((m) => (
                        <option key={m.user_id} value={m.user_id}>
                          {m.full_name || m.email} ({m.role})
                        </option>
                      ))}
                    </select>
                    <Button
                      size="sm"
                      variant="outline"
                      className="rounded-xl"
                      disabled={busy || !newOwnerId || !reason.trim()}
                      onClick={() =>
                        runAction('transfer_ownership', { newOwnerUserId: newOwnerId })
                      }
                    >
                      Transfer
                    </Button>
                  </div>
                </div>
              )}

              <div className="space-y-2.5 border-t pt-4">
                <p className="text-muted-foreground text-[11px] font-semibold tracking-wider uppercase">
                  Lifecycle Danger Zone
                </p>
                <div className="flex flex-wrap gap-2">
                  {company.status !== 'suspended' ? (
                    <Button
                      size="sm"
                      variant="destructive"
                      className="rounded-xl"
                      disabled={busy || !reason.trim()}
                      onClick={() => runAction('suspend')}
                    >
                      <PauseOctagon className="mr-1.5 h-3.5 w-3.5" />
                      Suspend Company
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      className="rounded-xl"
                      disabled={busy || !reason.trim()}
                      onClick={() => runAction('reactivate')}
                    >
                      <PlayCircle className="mr-1.5 h-3.5 w-3.5" />
                      Reactivate Company
                    </Button>
                  )}
                  {company.status !== 'cancelled' && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="rounded-xl text-rose-600 hover:bg-rose-500/10 hover:text-rose-700"
                      disabled={busy || !reason.trim()}
                      onClick={() => {
                        if (window.confirm(`Archive/cancel company "${company.name}"?`)) {
                          void runAction('archive');
                        }
                      }}
                    >
                      <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                      Archive / Cancel
                    </Button>
                  )}
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {activeTab === 'plans' && <CompanyEntitlementsSection companyId={companyId} />}

      {activeTab === 'activity' && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card className="border-border/70 shadow-xs">
            <CardHeader className="border-border/50 border-b pb-4">
              <CardTitle className="flex items-center gap-2 text-base font-semibold">
                <Mail className="text-primary h-4 w-4" />
                Owner & Member Invitations
              </CardTitle>
            </CardHeader>
            <CardContent className="divide-border/50 divide-y pt-2 text-xs">
              {invitations.length === 0 ? (
                <p className="text-muted-foreground py-6 text-center">No invitations found.</p>
              ) : (
                invitations.map((inv) => {
                  const isAccepted = Boolean(inv.accepted_at || inv.redeemed_at);
                  const isExpired = new Date(inv.expires_at).getTime() <= Date.now();
                  const isPending = !inv.revoked_at && !isAccepted && !isExpired;
                  return (
                    <div key={inv.id} className="flex items-center justify-between gap-3 py-3">
                      <div className="min-w-0">
                        <p className="truncate font-medium">
                          {inv.invitee_name ? `${inv.invitee_name} · ` : ''}
                          {inv.email}{' '}
                          <span className="text-muted-foreground font-normal">({inv.role})</span>
                        </p>
                        <p className="text-muted-foreground mt-0.5">
                          Expires {new Date(inv.expires_at).toLocaleString()}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <Badge
                          variant={isAccepted ? 'default' : 'outline'}
                          className="rounded-full"
                        >
                          {inv.revoked_at
                            ? 'Revoked'
                            : isAccepted
                              ? 'Accepted'
                              : isExpired
                                ? 'Expired'
                                : 'Pending'}
                        </Badge>
                        {isPending && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy || !reason.trim()}
                            onClick={() =>
                              runAction('revoke_invitation', { invitationId: inv.id })
                            }
                          >
                            Revoke
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </CardContent>
          </Card>

          <Card className="border-border/70 shadow-xs">
            <CardHeader className="border-border/50 border-b pb-4">
              <CardTitle className="flex items-center gap-2 text-base font-semibold">
                <History className="text-primary h-4 w-4" />
                Administrative Activity History
              </CardTitle>
            </CardHeader>
            <CardContent className="divide-border/50 divide-y pt-2 text-xs">
              {auditLogs.length === 0 ? (
                <p className="text-muted-foreground py-6 text-center">No audit events yet.</p>
              ) : (
                auditLogs.map((log) => (
                  <div key={log.id} className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0">
                      <Badge variant="outline" className="mr-2 rounded-full font-mono text-[11px]">
                        {log.action}
                      </Badge>
                      <span className="text-muted-foreground">{log.admin_email || 'system'}</span>
                    </div>
                    <span className="text-muted-foreground shrink-0">
                      {new Date(log.created_at).toLocaleString()}
                    </span>
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
