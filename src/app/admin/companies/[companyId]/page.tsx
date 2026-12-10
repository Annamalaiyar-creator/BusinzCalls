'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  ArrowLeft,
  Building2,
  Check,
  Copy,
  Loader2,
  PauseOctagon,
  PlayCircle,
  RefreshCw,
  ShieldAlert,
  Trash2,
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

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <Link
            href="/admin/companies"
            className="text-muted-foreground hover:text-foreground mb-1 inline-flex items-center gap-1 text-xs"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to Companies
          </Link>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            <Building2 className="text-primary h-6 w-6" />
            {company.name}
          </h1>
          <p className="text-muted-foreground font-mono text-xs">{company.id}</p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline">
            {formatAccessTypeLabel(company.access_type)}
          </Badge>
          {company.access_type === 'free_trial' && company.trial_days ? (
            <Badge variant="outline">{formatTrialDurationLabel(company.trial_days)}</Badge>
          ) : null}
          <Badge
            variant={
              company.status === 'suspended' || company.status === 'cancelled'
                ? 'destructive'
                : 'default'
            }
            className="capitalize"
          >
            {company.status}
          </Badge>
        </div>
      </div>

      {/* Resource Counts (Metadata Only) */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {[
          ['Users', counts.user_count],
          ['Employees', counts.employee_count],
          ['WhatsApp Total', counts.whatsapp_count],
          ['WhatsApp Connected', counts.connected_whatsapp_count],
          ['AI Agents', counts.ai_agent_count],
          ['Integrations', counts.integration_count],
        ].map(([label, val]) => (
          <Card key={String(label)}>
            <CardContent className="pt-4">
              <p className="text-muted-foreground text-xs">{label}</p>
              <p className="mt-1 text-xl font-semibold">{val}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Company & Owner Overview */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <CardTitle className="text-base">Company & Owner Metadata</CardTitle>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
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
                }}
              >
                {editCompanyOpen ? 'Close Edit' : 'Edit Company'}
              </Button>
              {!company.owner_user_id && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setPendingOwnerName(latestPendingOwnerInvite?.invitee_name ?? '');
                    setPendingOwnerEmail(latestPendingOwnerInvite?.email ?? company.contact_email ?? '');
                    setPendingOwnerPhone(latestPendingOwnerInvite?.invitee_phone ?? '');
                    setEditOwnerOpen((v) => !v);
                  }}
                >
                  {editOwnerOpen ? 'Close Owner Edit' : 'Edit Pending Owner'}
                </Button>
              )}
            </div>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            {editCompanyOpen && (
              <form onSubmit={handleSaveCompany} className="mb-4 space-y-2 rounded-md border p-3 text-xs">
                <div className="grid gap-2 sm:grid-cols-2">
                  <div>
                    <Label className="text-xs">Company Name *</Label>
                    <Input value={editName} onChange={(e) => setEditName(e.target.value)} required />
                  </div>
                  <div>
                    <Label className="text-xs">Legal Name</Label>
                    <Input value={editLegalName} onChange={(e) => setEditLegalName(e.target.value)} />
                  </div>
                  <div>
                    <Label className="text-xs">Contact Email</Label>
                    <Input type="email" value={editContactEmail} onChange={(e) => setEditContactEmail(e.target.value)} />
                  </div>
                  <div>
                    <Label className="text-xs">Contact Mobile</Label>
                    <Input value={editContactPhone} onChange={(e) => setEditContactPhone(e.target.value)} />
                  </div>
                  <div>
                    <Label className="text-xs">Country</Label>
                    <select
                      className="border-input bg-background h-8 w-full rounded-md border px-2 text-xs"
                      value={editCountry}
                      onChange={(e) => setEditCountry(e.target.value)}
                    >
                      {COUNTRY_OPTIONS.map((c) => (
                        <option key={c.code} value={c.name}>{c.name}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <Label className="text-xs">Timezone</Label>
                    <select
                      className="border-input bg-background h-8 w-full rounded-md border px-2 text-xs"
                      value={editTimezone}
                      onChange={(e) => setEditTimezone(e.target.value)}
                    >
                      {TIMEZONE_OPTIONS.map((tz) => (
                        <option key={tz} value={tz}>{tz}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <Label className="text-xs">Currency</Label>
                    <select
                      className="border-input bg-background h-8 w-full rounded-md border px-2 text-xs"
                      value={editCurrency}
                      onChange={(e) => setEditCurrency(e.target.value)}
                    >
                      {CURRENCY_OPTIONS.map((cur) => (
                        <option key={cur} value={cur}>{cur}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <Label className="text-xs">GSTIN / Tax ID</Label>
                    <Input value={editTaxId} onChange={(e) => setEditTaxId(e.target.value)} />
                  </div>
                </div>
                <div>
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
              <form onSubmit={handleSavePendingOwner} className="mb-4 space-y-2 rounded-md border p-3 text-xs">
                <p className="font-medium">Edit Pending Owner (Revokes previous invite if email changes)</p>
                <div className="grid gap-2 sm:grid-cols-3">
                  <div>
                    <Label className="text-xs">Owner Name *</Label>
                    <Input value={pendingOwnerName} onChange={(e) => setPendingOwnerName(e.target.value)} required />
                  </div>
                  <div>
                    <Label className="text-xs">Owner Email *</Label>
                    <Input type="email" value={pendingOwnerEmail} onChange={(e) => setPendingOwnerEmail(e.target.value)} required />
                  </div>
                  <div>
                    <Label className="text-xs">Owner Mobile</Label>
                    <Input value={pendingOwnerPhone} onChange={(e) => setPendingOwnerPhone(e.target.value)} />
                  </div>
                </div>
                <div>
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

            <div className="flex justify-between">
              <span className="text-muted-foreground">Legal Name</span>
              <span>{company.legal_name || '-'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Contact Email / Mobile</span>
              <span>{company.contact_email || '-'} · {company.contact_phone || '-'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Country / Timezone / Currency</span>
              <span>{company.country || '-'} · {company.timezone || '-'} · {company.default_currency || 'INR'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Address</span>
              <span>{company.company_address || '-'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">GSTIN / Tax ID</span>
              <span>{company.tax_id || '-'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Configured Storage Limit</span>
              <span>{formatStorageMb(configuredStorageLimit)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Owner</span>
              <span>
                {owner ? `${owner.full_name || owner.email} (${owner.email})` : 'Pending invitation'}
              </span>
            </div>
            {company.trial_ends_at && (
              <div className="flex justify-between">
                <span className="text-muted-foreground">Trial Ends</span>
                <span>{new Date(company.trial_ends_at).toLocaleString()}</span>
              </div>
            )}
            {company.suspension_reason && (
              <div className="rounded-md bg-rose-500/10 p-2 text-xs text-rose-700">
                Suspension reason: {company.suspension_reason}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Lifecycle & Invitation Actions */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <ShieldAlert className="h-4 w-4" />
              Administrative Actions
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <Label className="text-xs">
                Administrative Reason (required for suspend, archive, revoke, transfer)
              </Label>
              <Input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Enter reason for audit log..."
              />
            </div>

            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => runAction('resend_invitation')}
              >
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                Regenerate Owner Invite
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !reason.trim()}
                onClick={() => runAction('revoke_invitation')}
              >
                Revoke Pending Invite
              </Button>
              {company.status !== 'suspended' ? (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy || !reason.trim()}
                  onClick={() => runAction('suspend')}
                >
                  <PauseOctagon className="mr-1.5 h-3.5 w-3.5" />
                  Suspend Company
                </Button>
              ) : (
                <Button
                  size="sm"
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
                  variant="ghost"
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

            {inviteLink && (
              <div className="bg-muted flex items-center gap-2 rounded-md border p-2.5">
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
                  {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                </Button>
              </div>
            )}

            {transferableMembers.length > 0 && (
              <div className="border-t pt-3 space-y-2">
                <Label className="text-xs">Transfer Company Ownership</Label>
                <div className="flex gap-2">
                  <select
                    className="border-input bg-background flex-1 rounded-md border px-2 py-1.5 text-xs"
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
          </CardContent>
        </Card>
      </div>

      {/* Invitations & Audit History */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Owner & Member Invitations</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            {invitations.length === 0 ? (
              <p className="text-muted-foreground">No invitations found.</p>
            ) : (
              invitations.map((inv) => {
                const isAccepted = Boolean(inv.accepted_at || inv.redeemed_at);
                const isExpired = new Date(inv.expires_at).getTime() <= Date.now();
                const isPending = !inv.revoked_at && !isAccepted && !isExpired;
                return (
                  <div key={inv.id} className="flex items-center justify-between gap-2 border-b pb-2 last:border-0">
                    <div>
                      <p className="font-medium">
                        {inv.invitee_name ? `${inv.invitee_name} · ` : ''}
                        {inv.email} ({inv.role})
                      </p>
                      <p className="text-muted-foreground">
                        Expires {new Date(inv.expires_at).toLocaleString()}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge variant="outline">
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

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Administrative Activity History</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            {auditLogs.length === 0 ? (
              <p className="text-muted-foreground">No audit events yet.</p>
            ) : (
              auditLogs.map((log) => (
                <div key={log.id} className="flex items-center justify-between border-b pb-2 last:border-0">
                  <div>
                    <Badge variant="outline" className="mr-1.5">{log.action}</Badge>
                    <span>{log.admin_email || 'system'}</span>
                  </div>
                  <span className="text-muted-foreground">
                    {new Date(log.created_at).toLocaleString()}
                  </span>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>

      <CompanyEntitlementsSection companyId={companyId} />
    </div>
  );
}
