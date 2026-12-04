'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  Plus,
  Power,
  RefreshCw,
  Settings2,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Unplug,
  Users,
  Zap,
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

export type ConnectionState =
  | 'connecting'
  | 'connected'
  | 'action_required'
  | 'token_expiring'
  | 'expired'
  | 'disconnected'
  | 'failed';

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
  connection_method?: 'manual' | 'embedded_signup' | 'coexistence';
  connection_state?: ConnectionState;
  is_coexistence?: boolean;
  token_expires_at?: string | null;
  last_health_check_at?: string | null;
  last_health_error?: string | null;
  assigned_agent_ids?: string[];
  ai_reply_mode?: 'disabled' | 'test' | 'live' | null;
}

declare global {
  interface Window {
    FB?: {
      init: (params: Record<string, unknown>) => void;
      login: (
        cb: (resp: { authResponse?: { code?: string }; status?: string }) => void,
        opts: Record<string, unknown>
      ) => void;
    };
    fbAsyncInit?: () => void;
  }
}

const STATE_BADGE: Record<ConnectionState, { label: string; cls: string }> = {
  connecting: { label: 'Connecting', cls: 'bg-blue-500/10 text-blue-700 dark:text-blue-400' },
  connected: { label: 'Connected', cls: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' },
  action_required: { label: 'Action required', cls: 'bg-amber-500/10 text-amber-700 dark:text-amber-400' },
  token_expiring: { label: 'Token expiring', cls: 'bg-amber-500/10 text-amber-700 dark:text-amber-400' },
  expired: { label: 'Expired', cls: 'bg-red-500/10 text-red-700 dark:text-red-400' },
  disconnected: { label: 'Disconnected', cls: 'bg-muted text-muted-foreground' },
  failed: { label: 'Failed', cls: 'bg-red-500/10 text-red-700 dark:text-red-400' },
};

const METHOD_LABEL: Record<string, string> = {
  coexistence: 'WhatsApp Business App (Coexistence)',
  embedded_signup: 'Official Embedded Signup',
  manual: 'Manual API',
};

function isValidMetaOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return (
      u.protocol === 'https:' &&
      (u.hostname === 'www.facebook.com' ||
        u.hostname === 'web.facebook.com' ||
        u.hostname.endsWith('.facebook.com'))
    );
  } catch {
    return false;
  }
}

function loadFacebookSdk(appId: string): Promise<NonNullable<Window['FB']>> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined') {
      reject(new Error('Browser environment required'));
      return;
    }
    if (window.FB) {
      window.FB.init({ appId, autoLogAppEvents: true, xfbml: true, version: 'v21.0' });
      resolve(window.FB);
      return;
    }
    window.fbAsyncInit = () => {
      if (!window.FB) {
        reject(new Error('Facebook SDK failed to initialize'));
        return;
      }
      window.FB.init({ appId, autoLogAppEvents: true, xfbml: true, version: 'v21.0' });
      resolve(window.FB);
    };
    const existing = document.getElementById('facebook-jssdk');
    if (!existing) {
      const script = document.createElement('script');
      script.id = 'facebook-jssdk';
      script.src = 'https://connect.facebook.net/en_US/sdk.js';
      script.async = true;
      script.defer = true;
      script.onerror = () => reject(new Error('Failed to load Meta JavaScript SDK'));
      document.body.appendChild(script);
    }
  });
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
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [onboardingMode, setOnboardingMode] = useState<'coexistence' | 'embedded_signup' | null>(null);
  const [historySyncConsent, setHistorySyncConsent] = useState(false);
  const completingRef = useRef(false);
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

  const handleDisconnect = async (item: WhatsAppAccountItem) => {
    const res = await fetch(`/api/whatsapp/accounts/${item.id}/disconnect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(json.error || 'Failed to disconnect');
      return;
    }
    toast.success('Disconnected from BusinzCalls (your WhatsApp Business App remains active).');
    await load();
  };

  const launchOfficialOnboarding = async (
    mode: 'coexistence' | 'embedded_signup',
    reconnectConfigId?: string
  ) => {
    if (completingRef.current) return;
    setOnboardingMode(mode);
    try {
      const startRes = await fetch('/api/whatsapp/onboarding/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode,
          reconnect_config_id: reconnectConfigId ?? null,
        }),
      });
      const startJson = (await startRes.json().catch(() => ({}))) as {
        sessionId?: string;
        appId?: string;
        configId?: string;
        error?: string;
      };
      if (!startRes.ok || !startJson.sessionId || !startJson.appId || !startJson.configId) {
        toast.error(startJson.error || 'Could not start Meta onboarding session');
        setOnboardingMode(null);
        return;
      }

      const sessionId = startJson.sessionId;
      let capturedWabaId: string | null = null;
      let capturedPhoneId: string | null = null;
      let capturedBusinessId: string | null = null;

      const onMessage = (event: MessageEvent) => {
        if (!isValidMetaOrigin(event.origin)) return;
        try {
          const data =
            typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
          if (!data || data.type !== 'WA_EMBEDDED_SIGNUP') return;

          if (
            data.event === 'FINISH' ||
            data.event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'
          ) {
            capturedWabaId = data.data?.waba_id ?? null;
            capturedPhoneId = data.data?.phone_number_id ?? null;
            capturedBusinessId = data.data?.business_id ?? null;
          } else if (data.event === 'CANCEL' || data.event === 'ERROR') {
            void fetch('/api/whatsapp/onboarding/event', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                sessionId,
                event: data.event,
                errorMessage: data.data?.error_message ?? null,
              }),
            });
          }
        } catch {
          // Ignore non-JSON postMessages from unrelated frames
        }
      };

      window.addEventListener('message', onMessage);
      const fb = await loadFacebookSdk(startJson.appId);

      fb.login(
        (resp) => {
          void (async () => {
            try {
              const code = resp.authResponse?.code;
              if (!code) {
                await fetch('/api/whatsapp/onboarding/event', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ sessionId, event: 'CANCEL' }),
                });
                toast.info('WhatsApp onboarding was cancelled.');
                return;
              }
              if (completingRef.current) return;
              completingRef.current = true;

              const compRes = await fetch('/api/whatsapp/onboarding/complete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  sessionId,
                  code,
                  wabaId: capturedWabaId,
                  phoneNumberId: capturedPhoneId,
                  businessId: capturedBusinessId,
                  historySyncConsent,
                }),
              });
              const compJson = (await compRes.json().catch(() => ({}))) as {
                error?: string;
                warning?: string;
              };
              if (!compRes.ok) {
                toast.error(compJson.error || 'Failed to complete WhatsApp connection');
                return;
              }
              if (compJson.warning) {
                toast.warning(`Connected with warning: ${compJson.warning}`);
              } else {
                toast.success('WhatsApp number connected successfully!');
              }
              setAddOpen(false);
              await load();
            } finally {
              completingRef.current = false;
              setOnboardingMode(null);
              window.removeEventListener('message', onMessage);
            }
          })();
        },
        {
          config_id: startJson.configId,
          response_type: 'code',
          override_default_response_type: true,
          extras:
            mode === 'coexistence'
              ? {
                  setup: {},
                  featureType: 'whatsapp_business_app_onboarding',
                  sessionInfoVersion: '3',
                }
              : {
                  setup: {},
                  sessionInfoVersion: '3',
                },
        }
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to launch Meta onboarding');
      setOnboardingMode(null);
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
          <Button
            type="button"
            size="sm"
            onClick={() => setAddOpen(true)}
          >
            <Plus className="mr-1.5 h-3.5 w-3.5" />
            Add WhatsApp Account
          </Button>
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
            const connState: ConnectionState =
              acc.connection_state ||
              (acc.is_active && acc.status === 'connected' ? 'connected' : 'disconnected');
            const badge = STATE_BADGE[connState];
            const methodLabel =
              METHOD_LABEL[acc.connection_method || (acc.is_coexistence ? 'coexistence' : 'manual')] ||
              'Manual API';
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
                        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${badge.cls}`}
                      >
                        {connState === 'connected' ? (
                          <CheckCircle2 className="h-3 w-3" />
                        ) : (
                          <ShieldAlert className="h-3 w-3" />
                        )}
                        {badge.label}
                      </span>
                      <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[11px]">
                        {methodLabel}
                      </span>
                    </div>
                    <div className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs">
                      <span>Number: {acc.display_phone_number || 'Pending Meta sync'}</span>
                      <span>Employees: {assignedCount}</span>
                      <span>AI Mode: {acc.ai_reply_mode || 'disabled'}</span>
                      <span>
                        Token expiry:{' '}
                        {acc.token_expires_at
                          ? new Date(acc.token_expires_at).toLocaleDateString()
                          : 'Permanent / System'}
                      </span>
                      <span>
                        Last health check:{' '}
                        {acc.last_health_check_at
                          ? new Date(acc.last_health_check_at).toLocaleString()
                          : acc.last_activity_at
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
                          onClick={() =>
                            launchOfficialOnboarding(
                              acc.is_coexistence ? 'coexistence' : 'embedded_signup',
                              acc.id
                            )
                          }
                          disabled={onboardingMode !== null}
                        >
                          <Zap className="mr-1 h-3.5 w-3.5" />
                          Reconnect
                        </Button>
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
                        {connState !== 'disconnected' ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => handleDisconnect(acc)}
                          >
                            <Unplug className="mr-1 h-3.5 w-3.5" />
                            Disconnect
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => handleToggleActive(acc)}
                          >
                            <Power className="mr-1 h-3.5 w-3.5" />
                            Enable
                          </Button>
                        )}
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

      {/* Add WhatsApp Account Dialog: 3 Official Options */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Add WhatsApp Account</DialogTitle>
            <DialogDescription>
              Choose how you want to connect your WhatsApp number to BusinzCalls.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            {/* Option 1: WhatsApp Business App Coexistence (Recommended) */}
            <div className="border-primary/40 bg-primary/5 space-y-2.5 rounded-lg border p-3.5">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <Smartphone className="text-primary h-4 w-4" />
                    <span className="text-sm font-semibold">
                      Option 1 — Connect WhatsApp Business App
                    </span>
                    <span className="bg-primary text-primary-foreground rounded px-1.5 py-0.5 text-[10px] font-medium">
                      Recommended
                    </span>
                  </div>
                  <p className="text-muted-foreground mt-1 text-xs">
                    Connect an eligible existing WhatsApp Business App number and keep using your
                    mobile Business App alongside BusinzCalls via official Meta Coexistence.
                  </p>
                </div>
              </div>
              <p className="text-muted-foreground text-[11px]">
                Eligibility: Requires an active WhatsApp Business App (not personal WhatsApp). QR
                verification may be prompted by Meta. Your mobile app will not be deregistered.
              </p>
              <label className="flex cursor-pointer items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={historySyncConsent}
                  onChange={(e) => setHistorySyncConsent(e.target.checked)}
                />
                <span>Allow supported contact &amp; message sync from Meta Coexistence</span>
              </label>
              <Button
                type="button"
                className="w-full"
                onClick={() => launchOfficialOnboarding('coexistence')}
                disabled={onboardingMode !== null}
              >
                {onboardingMode === 'coexistence' && (
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                )}
                Connect WhatsApp Business App
              </Button>
            </div>

            {/* Option 2: New Cloud API number via Embedded Signup */}
            <div className="border-border space-y-2 rounded-lg border p-3.5">
              <div className="flex items-center gap-2">
                <Zap className="text-foreground h-4 w-4" />
                <span className="text-sm font-semibold">
                  Option 2 — Connect a new WhatsApp number
                </span>
              </div>
              <p className="text-muted-foreground text-xs">
                Use official Meta Embedded Signup to register a new WhatsApp Cloud API phone number
                without copying tokens manually.
              </p>
              <Button
                type="button"
                variant="outline"
                className="w-full"
                onClick={() => launchOfficialOnboarding('embedded_signup')}
                disabled={onboardingMode !== null}
              >
                {onboardingMode === 'embedded_signup' && (
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                )}
                Connect a new WhatsApp number
              </Button>
            </div>

            {/* Option 3: Manual API Configuration under Advanced Setup */}
            <div className="border-border rounded-lg border">
              <button
                type="button"
                onClick={() => setAdvancedOpen((v) => !v)}
                className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-medium"
              >
                <span>Option 3 — Advanced Setup (Manual API configuration)</span>
                {advancedOpen ? (
                  <ChevronUp className="h-4 w-4" />
                ) : (
                  <ChevronDown className="h-4 w-4" />
                )}
              </button>
              {advancedOpen && (
                <form onSubmit={handleAdd} className="border-border space-y-3 border-t p-3.5">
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
                Verify &amp; Connect
              </Button>
            </DialogFooter>
          </form>
              )}
            </div>
          </div>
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
