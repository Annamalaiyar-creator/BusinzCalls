'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import {
  CheckCircle2,
  Loader2,
  Plus,
  Power,
  RefreshCw,
  Settings2,
  ShieldAlert,
  Sparkles,
  Users,
} from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { formatWhatsAppConnectionLabel } from '@/lib/whatsapp/connection-label';
import { fetchAccountMembers, memberLabel } from '@/lib/account/members';
import type { AccountMember } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

export interface WhatsAppAccountItem {
  id: string;
  display_name: string | null;
  display_phone_number: string | null;
  phone_number_id: string;
  waba_id: string | null;
  business_portfolio_id: string | null;
  meta_app_id: string | null;
  status: 'connected' | 'disconnected';
  quality_rating: string;
  registration_status: string;
  webhook_health: string;
  is_default: boolean;
  is_active: boolean;
  last_activity_at: string | null;
  last_registration_error: string | null;
  assigned_agent_ids?: string[];
  ai_reply_mode?: 'disabled' | 'test' | 'live' | null;
}

export function WhatsAppAccountsManager() {
  const { accountRole } = useAuth();
  const isAdmin = accountRole ? canEditSettings(accountRole) : false;

  const [accounts, setAccounts] = useState<WhatsAppAccountItem[]>([]);
  const [members, setMembers] = useState<AccountMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [diagId, setDiagId] = useState<string | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [phoneNumberId, setPhoneNumberId] = useState('');
  const [wabaId, setWabaId] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [portfolioId, setPortfolioId] = useState('');
  const [metaAppId, setMetaAppId] = useState('');

  const [assignAccount, setAssignAccount] =
    useState<WhatsAppAccountItem | null>(null);
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);
  const [savingAssign, setSavingAssign] = useState(false);

  const [editAccount, setEditAccount] =
    useState<WhatsAppAccountItem | null>(null);
  const [editName, setEditName] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [accRes, memList] = await Promise.all([
        fetch('/api/whatsapp/accounts'),
        fetchAccountMembers(),
      ]);
      const json = await accRes.json().catch(() => ({}));
      if (accRes.ok && Array.isArray(json.accounts)) {
        setAccounts(json.accounts);
      }
      setMembers(memList);
    } catch {
      toast.error('Failed to load WhatsApp accounts');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch('/api/whatsapp/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          display_name: displayName,
          phone_number_id: phoneNumberId,
          waba_id: wabaId || null,
          access_token: accessToken,
          business_portfolio_id: portfolioId || null,
          meta_app_id: metaAppId || null,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Failed to connect WhatsApp account');
        return;
      }
      toast.success('WhatsApp account connected');
      setAddOpen(false);
      setDisplayName('');
      setPhoneNumberId('');
      setWabaId('');
      setAccessToken('');
      setPortfolioId('');
      setMetaAppId('');
      await load();
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (id: string) => {
    setTestingId(id);
    try {
      const res = await fetch(`/api/whatsapp/accounts/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'test' }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Connection test failed');
        return;
      }
      toast.success(
        `Connection verified (${json.display_phone_number || 'OK'} · webhook: ${json.webhook_health})`
      );
      await load();
    } finally {
      setTestingId(null);
    }
  };

  const handleToggleActive = async (item: WhatsAppAccountItem) => {
    const res = await fetch(`/api/whatsapp/accounts/${item.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: !item.is_active }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(json.error || 'Failed to update status');
      return;
    }
    toast.success(
      item.is_active
        ? 'Connection disabled locally (Meta registration unchanged).'
        : 'Connection enabled.'
    );
    await load();
  };

  const handleSaveAssign = async () => {
    if (!assignAccount) return;
    setSavingAssign(true);
    try {
      const res = await fetch(`/api/whatsapp/accounts/${assignAccount.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigned_agent_ids: selectedAgents }),
      });
      if (!res.ok) {
        toast.error('Failed to update employee assignments');
        return;
      }
      toast.success('Employee assignments updated');
      setAssignAccount(null);
      await load();
    } finally {
      setSavingAssign(false);
    }
  };

  const handleSaveEdit = async () => {
    if (!editAccount) return;
    setSavingEdit(true);
    try {
      const res = await fetch(`/api/whatsapp/accounts/${editAccount.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ display_name: editName }),
      });
      if (!res.ok) {
        toast.error('Failed to update account');
        return;
      }
      toast.success('Account updated');
      setEditAccount(null);
      await load();
    } finally {
      setSavingEdit(false);
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-4">
        <div>
          <CardTitle className="text-base">WhatsApp Accounts</CardTitle>
          <p className="text-muted-foreground mt-0.5 text-xs">
            Manage connected WhatsApp Business phone numbers, AI modes, and employee access.
          </p>
        </div>
        {isAdmin && (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled
              title="Official Embedded Signup onboarding will be available in Phase H"
            >
              Embedded Signup (Phase H)
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => setAddOpen(true)}
            >
              <Plus className="mr-1.5 h-3.5 w-3.5" />
              Add Account
            </Button>
          </div>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {loading ? (
          <div className="text-muted-foreground flex items-center gap-2 py-4 text-sm">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading WhatsApp accounts...
          </div>
        ) : accounts.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            No WhatsApp Business accounts connected yet.
          </p>
        ) : (
          accounts.map((acc) => {
            const assignedCount = acc.assigned_agent_ids?.length ?? 0;
            const diagOpen = diagId === acc.id;
            return (
              <div
                key={acc.id}
                className="border-border space-y-2.5 rounded-lg border p-3.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-foreground text-sm font-semibold">
                        {formatWhatsAppConnectionLabel(acc)}
                      </span>
                      {acc.is_default && (
                        <span className="bg-primary/10 text-primary rounded px-1.5 py-0.5 text-[11px] font-medium">
                          Primary
                        </span>
                      )}
                      <span
                        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${
                          acc.is_active && acc.status === 'connected'
                            ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                            : 'bg-muted text-muted-foreground'
                        }`}
                      >
                        {acc.is_active && acc.status === 'connected' ? (
                          <CheckCircle2 className="h-3 w-3" />
                        ) : (
                          <ShieldAlert className="h-3 w-3" />
                        )}
                        {acc.is_active ? acc.status : 'disabled'}
                      </span>
                    </div>
                    <div className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs">
                      <span>Number: {acc.display_phone_number || 'Pending Meta sync'}</span>
                      <span>Quality: {acc.quality_rating}</span>
                      <span>AI Mode: {acc.ai_reply_mode || 'disabled'}</span>
                      <span>Webhook: {acc.webhook_health}</span>
                      <span>Employees: {assignedCount}</span>
                      <span>
                        Last activity:{' '}
                        {acc.last_activity_at
                          ? new Date(acc.last_activity_at).toLocaleString()
                          : '—'}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => handleTest(acc.id)}
                      disabled={testingId === acc.id}
                    >
                      {testingId === acc.id ? (
                        <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="mr-1 h-3.5 w-3.5" />
                      )}
                      Test Connection
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setDiagId(diagOpen ? null : acc.id)}
                    >
                      Diagnostics
                    </Button>
                    {isAdmin && (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setEditAccount(acc);
                            setEditName(acc.display_name || '');
                          }}
                        >
                          <Settings2 className="mr-1 h-3.5 w-3.5" />
                          Edit
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setAssignAccount(acc);
                            setSelectedAgents(acc.assigned_agent_ids ?? []);
                          }}
                        >
                          <Users className="mr-1 h-3.5 w-3.5" />
                          Assign
                        </Button>
                        <Link
                          href={`/agents?whatsapp_config_id=${acc.id}`}
                          className="border-input bg-background hover:bg-accent inline-flex h-8 items-center rounded-md border px-2.5 text-xs font-medium"
                        >
                          <Sparkles className="mr-1 h-3.5 w-3.5" />
                          Configure AI
                        </Link>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => handleToggleActive(acc)}
                        >
                          <Power className="mr-1 h-3.5 w-3.5" />
                          {acc.is_active ? 'Disable' : 'Enable'}
                        </Button>
                      </>
                    )}
                  </div>
                </div>

                {diagOpen && (
                  <div className="bg-muted/40 border-border grid gap-1 rounded border p-2.5 font-mono text-[11px]">
                    <div>phone_number_id: {acc.phone_number_id}</div>
                    <div>waba_id: {acc.waba_id || '—'}</div>
                    <div>registration_status: {acc.registration_status}</div>
                    <div>webhook_health: {acc.webhook_health}</div>
                    {acc.last_registration_error && (
                      <div className="text-destructive">
                        last_error: {acc.last_registration_error}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </CardContent>

      {/* Add Official Cloud API Account Dialog */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add WhatsApp Business Account</DialogTitle>
            <DialogDescription>
              Connect an official Meta WhatsApp Cloud API phone number. Credentials are encrypted at rest and never auto-deregistered.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleAdd} className="space-y-3">
            <div className="space-y-1">
              <Label>Account Display Name</Label>
              <Input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="e.g. Sales Line 2"
                required
              />
            </div>
            <div className="space-y-1">
              <Label>Meta Phone Number ID</Label>
              <Input
                value={phoneNumberId}
                onChange={(e) => setPhoneNumberId(e.target.value)}
                placeholder="e.g. 102938475610293"
                required
              />
            </div>
            <div className="space-y-1">
              <Label>Meta WABA ID</Label>
              <Input
                value={wabaId}
                onChange={(e) => setWabaId(e.target.value)}
                placeholder="WhatsApp Business Account ID"
              />
            </div>
            <div className="space-y-1">
              <Label>Permanent Access Token</Label>
              <Input
                type="password"
                value={accessToken}
                onChange={(e) => setAccessToken(e.target.value)}
                placeholder="EAA..."
                autoComplete="off"
                required
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label>Business Portfolio ID (optional)</Label>
                <Input
                  value={portfolioId}
                  onChange={(e) => setPortfolioId(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label>Meta App ID (optional)</Label>
                <Input
                  value={metaAppId}
                  onChange={(e) => setMetaAppId(e.target.value)}
                />
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setAddOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={saving}>
                {saving && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                Verify & Connect
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Edit Account Dialog */}
      <Dialog open={!!editAccount} onOpenChange={(o) => !o && setEditAccount(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit WhatsApp Account</DialogTitle>
          </DialogHeader>
          <div className="space-y-2">
            <Label>Display Name</Label>
            <Input value={editName} onChange={(e) => setEditName(e.target.value)} />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditAccount(null)}>
              Cancel
            </Button>
            <Button onClick={handleSaveEdit} disabled={savingEdit}>
              {savingEdit && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Assign Employees Dialog */}
      <Dialog
        open={!!assignAccount}
        onOpenChange={(o) => !o && setAssignAccount(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Assign Employees</DialogTitle>
            <DialogDescription>
              Select sales employees permitted to view and reply from{' '}
              {assignAccount?.display_name || assignAccount?.phone_number_id}. Admins always have access.
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-60 space-y-2 overflow-y-auto py-1">
            {members.map((m) => {
              const checked = selectedAgents.includes(m.user_id);
              return (
                <label
                  key={m.user_id}
                  className="border-border flex cursor-pointer items-center gap-2.5 rounded border px-3 py-2 text-sm"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() =>
                      setSelectedAgents(
                        checked
                          ? selectedAgents.filter((id) => id !== m.user_id)
                          : [...selectedAgents, m.user_id]
                      )
                    }
                  />
                  <span>{memberLabel(m)}</span>
                  <span className="text-muted-foreground ml-auto text-xs">
                    {m.role}
                  </span>
                </label>
              );
            })}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAssignAccount(null)}>
              Cancel
            </Button>
            <Button onClick={handleSaveAssign} disabled={savingAssign}>
              {savingAssign && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              Save Assignments
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
