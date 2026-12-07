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

  const { company, counts, owner, invitations, members, auditLogs } = detail;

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
          <Badge variant="outline" className="capitalize">
            {company.access_type.replace('_', ' ')}
          </Badge>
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
          <CardHeader>
            <CardTitle className="text-base">Company & Owner Metadata</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Legal Name</span>
              <span>{company.legal_name || '-'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Contact Email</span>
              <span>{company.contact_email || '-'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Country / Timezone</span>
              <span>{company.country || '-'} · {company.timezone || '-'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">GSTIN / Tax ID</span>
              <span>{company.tax_id || '-'}</span>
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
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || !reason.trim()}
                onClick={() => runAction('archive')}
              >
                <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                Archive / Cancel
              </Button>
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

            {members.length > 0 && (
              <div className="border-t pt-3 space-y-2">
                <Label className="text-xs">Transfer Company Ownership</Label>
                <div className="flex gap-2">
                  <select
                    className="border-input bg-background flex-1 rounded-md border px-2 py-1.5 text-xs"
                    value={newOwnerId}
                    onChange={(e) => setNewOwnerId(e.target.value)}
                  >
                    <option value="">Select active company member...</option>
                    {members.map((m) => (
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
              invitations.map((inv) => (
                <div key={inv.id} className="flex items-center justify-between border-b pb-2 last:border-0">
                  <div>
                    <p className="font-medium">{inv.email} ({inv.role})</p>
                    <p className="text-muted-foreground">
                      Expires {new Date(inv.expires_at).toLocaleString()}
                    </p>
                  </div>
                  <Badge variant="outline">
                    {inv.revoked_at
                      ? 'Revoked'
                      : inv.accepted_at
                        ? 'Accepted'
                        : new Date(inv.expires_at).getTime() <= Date.now()
                          ? 'Expired'
                          : 'Pending'}
                  </Badge>
                </div>
              ))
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
