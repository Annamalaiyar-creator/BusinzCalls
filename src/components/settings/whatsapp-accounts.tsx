'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  HelpCircle,
  Loader2,
  Plus,
  Power,
  QrCode,
  RefreshCw,
  Settings2,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Trash2,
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
  mock_qr: 'Mock QR (Dev/Test)',
  bsp: 'Authorized Solution Provider',
  bsp_360dialog: '360dialog Cloud API',
  bsp_twilio: 'Twilio WhatsApp API',
  whatsapp_web_manual: 'WhatsApp Web (Manual)',
};

interface ProviderFlagSummary {
  provider_key: string;
  is_enabled: boolean;
  source: string;
}

interface QrSessionState {
  sessionId: string;
  providerKey: string;
  qrPayload: string;
  expiresAt: string;
  status: string;
  phoneNumber?: string;
  error?: string;
}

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
  const isOwner = accountRole === 'owner';

  const [accounts, setAccounts] = useState<WhatsAppAccountItem[]>([]);
  const [members, setMembers] = useState<AccountMember[]>([]);
  const [providerFlags, setProviderFlags] = useState<ProviderFlagSummary[]>([]);
  const [togglingProvider, setTogglingProvider] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [diagId, setDiagId] = useState<string | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [assistedOpen, setAssistedOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [qrSession, setQrSession] = useState<QrSessionState | null>(null);
  const [qrLoading, setQrLoading] = useState(false);
  const [qrSecondsLeft, setQrSecondsLeft] = useState(0);
  const [bspOpen, setBspOpen] = useState<'bsp_360dialog' | 'bsp_twilio' | null>(null);
  const [bspDisplayName, setBspDisplayName] = useState('');
  const [bspPhoneId, setBspPhoneId] = useState('');
  const [bspAccountSid, setBspAccountSid] = useState('');
  const [bspToken, setBspToken] = useState('');
  const [bspSaving, setBspSaving] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [providerFlagsOpen, setProviderFlagsOpen] = useState(false);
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
  const [deleteAccount, setDeleteAccount] =
    useState<WhatsAppAccountItem | null>(null);
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);
  const [savingAssign, setSavingAssign] = useState(false);

  const [editAccount, setEditAccount] =
    useState<WhatsAppAccountItem | null>(null);
  const [editName, setEditName] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [accRes, memList, provRes] = await Promise.all([
        fetch('/api/whatsapp/accounts'),
        fetchAccountMembers(),
        isAdmin ? fetch('/api/whatsapp/providers') : Promise.resolve(null),
      ]);
      const json = await accRes.json().catch(() => ({}));
      if (accRes.ok && Array.isArray(json.accounts)) {
        setAccounts(json.accounts);
      }
      if (provRes && provRes.ok) {
        const pJson = await provRes.json().catch(() => ({}));
        if (Array.isArray(pJson.flags)) {
          setProviderFlags(pJson.flags);
        }
      }
      setMembers(memList);
    } catch {
      toast.error('Failed to load WhatsApp accounts');
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!qrSession || qrSession.status !== 'pending_qr') {
      setQrSecondsLeft(0);
      return;
    }
    const tick = () => {
      const diff = Math.max(
        0,
        Math.floor((new Date(qrSession.expiresAt).getTime() - Date.now()) / 1000)
      );
      setQrSecondsLeft(diff);
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [qrSession]);

  const startQrSession = async (providerKey: string) => {
    setQrLoading(true);
    try {
      const res = await fetch('/api/whatsapp/providers/qr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider_key: providerKey }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setQrSession({
          sessionId: '',
          providerKey,
          qrPayload: '',
          expiresAt: new Date().toISOString(),
          status: 'failed',
          error: json.error || 'Failed to generate QR code.',
        });
        return;
      }
      setQrSession({
        sessionId: json.sessionId,
        providerKey: json.providerKey,
        qrPayload: json.qrPayload,
        expiresAt: json.expiresAt,
        status: json.status,
      });
      setQrOpen(true);
      setAddOpen(false);
    } finally {
      setQrLoading(false);
    }
  };

  const simulateQrScan = async () => {
    if (!qrSession?.sessionId) return;
    setQrLoading(true);
    try {
      const res = await fetch('/api/whatsapp/providers/qr', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: qrSession.sessionId,
          action: 'simulate_scan',
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setQrSession((prev) =>
          prev ? { ...prev, status: 'failed', error: json.error || 'Pairing failed.' } : prev
        );
        return;
      }
      setQrSession((prev) =>
        prev
          ? {
              ...prev,
              status: 'connected',
              phoneNumber: json.phoneNumber,
              error: undefined,
            }
          : prev
      );
      toast.success('Mock QR connection paired');
      await load();
    } finally {
      setQrLoading(false);
    }
  };

  const handleToggleProviderFlag = async (providerKey: string, nextEnabled: boolean) => {
    setTogglingProvider(providerKey);
    try {
      const res = await fetch('/api/whatsapp/providers', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider_key: providerKey, is_enabled: nextEnabled }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Failed to update provider setting');
        return;
      }
      if (Array.isArray(json.flags)) {
        setProviderFlags(json.flags);
      }
      toast.success(`Provider ${providerKey} ${nextEnabled ? 'enabled' : 'disabled'}.`);
    } finally {
      setTogglingProvider(null);
    }
  };

  const handleConnectBsp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bspOpen) return;
    setBspSaving(true);
    try {
      const res = await fetch('/api/whatsapp/providers/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider_key: bspOpen,
          display_name: bspDisplayName,
          phone_number_id: bspPhoneId,
          account_sid: bspAccountSid || undefined,
          access_token: bspToken,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Failed to connect provider');
        return;
      }
      toast.success('WhatsApp provider connected');
      setBspOpen(null);
      setBspDisplayName('');
      setBspPhoneId('');
      setBspAccountSid('');
      setBspToken('');
      await load();
    } finally {
      setBspSaving(false);
    }
  };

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

  const handleDelete = async (item: WhatsAppAccountItem) => {
    const label = item.display_phone_number || item.display_name || item.phone_number_id;
    setDeletingAccount(true);
    try {
      const res = await fetch(`/api/whatsapp/accounts/${item.id}?force=true`, {
        method: 'DELETE',
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Failed to delete WhatsApp connection');
        return;
      }
      setDeleteAccount(null);
      toast.success(`Deleted ${label}. You can re-add this number anytime.`);
      await load();
    } finally {
      setDeletingAccount(false);
    }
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
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="text-destructive hover:text-destructive hover:bg-destructive/10"
                          onClick={() => setDeleteAccount(acc)}
                        >
                          <Trash2 className="mr-1 h-3.5 w-3.5" />
                          Delete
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
                placeholder="Enter name"
                required
              />
            </div>
            <div className="space-y-1">
              <Label>Meta Phone Number ID</Label>
              <Input
                value={phoneNumberId}
                onChange={(e) => setPhoneNumberId(e.target.value)}
                placeholder="Enter ID"
                required
              />
            </div>
            <div className="space-y-1">
              <Label>Meta WABA ID</Label>
              <Input
                value={wabaId}
                onChange={(e) => setWabaId(e.target.value)}
                placeholder="Enter WABA ID"
              />
            </div>
            <div className="space-y-1">
              <Label>Permanent Access Token</Label>
              <Input
                type="password"
                value={accessToken}
                onChange={(e) => setAccessToken(e.target.value)}
                placeholder="Enter access token"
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

            {/* Option 4: Official WhatsApp Web (Manual Launch) */}
            {providerFlags.find((f) => f.provider_key === 'whatsapp_web_manual')?.is_enabled !==
              false && (
              <div className="border-border space-y-2 rounded-lg border p-3.5">
                <div className="flex items-center gap-2">
                  <ExternalLink className="text-foreground h-4 w-4" />
                  <span className="text-sm font-semibold">
                    Option 4 — Official WhatsApp Web (Manual Launch)
                  </span>
                </div>
                <p className="text-muted-foreground text-xs">
                  Open official WhatsApp Web in a new browser tab for manual messaging.
                </p>
                <p className="text-muted-foreground text-[11px]">
                  Limitation: Official WhatsApp Web is manual-only and does not support automated
                  inbox synchronization, broadcasts, or AI auto-replies in BusinzCalls.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  className="w-full"
                  onClick={() => {
                    window.open('https://web.whatsapp.com', '_blank', 'noopener,noreferrer');
                  }}
                >
                  <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                  Open Official WhatsApp Web
                </Button>
              </div>
            )}

            {/* Option 5: Assisted Personal WhatsApp Onboarding */}
            {providerFlags.find((f) => f.provider_key === 'assisted_onboarding')?.is_enabled !==
              false && (
              <div className="border-border space-y-2 rounded-lg border p-3.5">
                <div className="flex items-center gap-2">
                  <HelpCircle className="text-foreground h-4 w-4" />
                  <span className="text-sm font-semibold">
                    Option 5 — Using Personal WhatsApp?
                  </span>
                </div>
                <p className="text-muted-foreground text-xs">
                  Step-by-step guided onboarding to safely transition a personal WhatsApp number to
                  WhatsApp Business App Coexistence or Cloud API without losing chat backups.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  className="w-full"
                  onClick={() => {
                    setAddOpen(false);
                    setAssistedOpen(true);
                  }}
                >
                  View Assisted Onboarding Guide
                </Button>
              </div>
            )}

            {/* Option 6: Optional Official BSPs (360dialog / Twilio) when enabled */}
            {providerFlags.some(
              (f) =>
                (f.provider_key === 'bsp_360dialog' || f.provider_key === 'bsp_twilio') &&
                f.is_enabled
            ) && (
              <div className="border-border space-y-2 rounded-lg border p-3.5">
                <div className="flex items-center gap-2">
                  <Settings2 className="text-foreground h-4 w-4" />
                  <span className="text-sm font-semibold">
                    Optional Official Providers (360dialog / Twilio)
                  </span>
                </div>
                <p className="text-muted-foreground text-xs">
                  Connect an optional authorized BSP with its own API credentials and pricing.
                  Direct Meta remains the primary default.
                </p>
                <div className="flex flex-wrap gap-2">
                  {providerFlags.some(
                    (f) => f.provider_key === 'bsp_360dialog' && f.is_enabled
                  ) && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setAddOpen(false);
                        setBspOpen('bsp_360dialog');
                      }}
                    >
                      Connect 360dialog
                    </Button>
                  )}
                  {providerFlags.some(
                    (f) => f.provider_key === 'bsp_twilio' && f.is_enabled
                  ) && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setAddOpen(false);
                        setBspOpen('bsp_twilio');
                      }}
                    >
                      Connect Twilio WhatsApp
                    </Button>
                  )}
                </div>
              </div>
            )}

            {/* Option 7: QR-Based Provider Connection (only when enabled & authorized) */}
            {providerFlags.some((f) => f.provider_key === 'mock_qr' && f.is_enabled) && (
              <div className="border-border space-y-2 rounded-lg border p-3.5">
                <div className="flex items-center gap-2">
                  <QrCode className="text-foreground h-4 w-4" />
                  <span className="text-sm font-semibold">
                    Option 6 — QR-Based Provider (Isolated Dev/Test)
                  </span>
                </div>
                <p className="text-muted-foreground text-xs">
                  Pair an authorized QR messaging provider or isolated development mock QR session.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  className="w-full"
                  disabled={qrLoading}
                  onClick={() => startQrSession('mock_qr')}
                >
                  {qrLoading && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                  Generate Pairing QR Code
                </Button>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Optional BSP Connect Modal (360dialog / Twilio) */}
      <Dialog open={!!bspOpen} onOpenChange={(o) => !o && setBspOpen(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              Connect {bspOpen === 'bsp_360dialog' ? '360dialog' : 'Twilio WhatsApp'}
            </DialogTitle>
            <DialogDescription>
              Credentials are verified live and encrypted at rest. Direct Meta remains default.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleConnectBsp} className="space-y-3">
            <div className="space-y-1">
              <Label>Display Name</Label>
              <Input
                value={bspDisplayName}
                onChange={(e) => setBspDisplayName(e.target.value)}
                placeholder="Enter name"
                required
              />
            </div>
            <div className="space-y-1">
              <Label>
                {bspOpen === 'bsp_twilio'
                  ? 'Twilio WhatsApp Sender (E.164 or whatsapp:+...)'
                  : 'WhatsApp Phone Number / Channel ID'}
              </Label>
              <Input
                value={bspPhoneId}
                onChange={(e) => setBspPhoneId(e.target.value)}
                placeholder="Enter phone number"
                required
              />
            </div>
            {bspOpen === 'bsp_twilio' && (
              <div className="space-y-1">
                <Label>Twilio Account SID</Label>
                <Input
                  value={bspAccountSid}
                  onChange={(e) => setBspAccountSid(e.target.value)}
                  placeholder="Enter Account SID"
                  required
                />
              </div>
            )}
            <div className="space-y-1">
              <Label>
                {bspOpen === 'bsp_360dialog' ? '360dialog API Key' : 'Twilio Auth Token'}
              </Label>
              <Input
                type="password"
                value={bspToken}
                onChange={(e) => setBspToken(e.target.value)}
                autoComplete="off"
                required
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setBspOpen(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={bspSaving}>
                {bspSaving && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                Verify &amp; Connect
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* QR Connection Modal */}
      <Dialog open={qrOpen} onOpenChange={setQrOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>QR Messaging Connection</DialogTitle>
            <DialogDescription>
              Provider: {qrSession?.providerKey || 'mock_qr'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            {qrSession?.error && (
              <div className="border-destructive/40 bg-destructive/10 text-destructive rounded border p-2.5 text-xs">
                {qrSession.error}
              </div>
            )}
            <div className="border-border bg-muted/30 flex flex-col items-center gap-2 rounded-lg border p-4 text-center">
              <QrCode className="text-foreground h-16 w-16" />
              <div className="text-xs font-medium">
                Status: {qrSession?.status || 'pending_qr'}
                {qrSession?.status === 'pending_qr' && ` (${qrSecondsLeft}s remaining)`}
              </div>
              {qrSession?.phoneNumber && (
                <div className="text-xs text-emerald-600 dark:text-emerald-400">
                  Connected Number: {qrSession.phoneNumber}
                </div>
              )}
              {qrSession?.qrPayload && qrSession.status === 'pending_qr' && (
                <code className="text-muted-foreground max-w-full break-all text-[10px]">
                  {qrSession.qrPayload}
                </code>
              )}
            </div>
            <p className="text-muted-foreground text-[11px]">
              Restrictions: QR pairing is strictly gated to authorized providers and isolated
              non-production mock testing. Unofficial WhatsApp Web scraping is not enabled.
            </p>
          </div>
          <DialogFooter className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={qrLoading}
              onClick={() => startQrSession(qrSession?.providerKey || 'mock_qr')}
            >
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              Refresh QR
            </Button>
            {qrSession?.status === 'pending_qr' && qrSession.providerKey === 'mock_qr' && (
              <Button type="button" disabled={qrLoading} onClick={simulateQrScan}>
                {qrLoading && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                Simulate Scan (Dev/Test)
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Assisted Personal WhatsApp Onboarding Guide */}
      <Dialog open={assistedOpen} onOpenChange={setAssistedOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Assisted Personal WhatsApp Onboarding</DialogTitle>
            <DialogDescription>
              Follow these official steps to move from personal WhatsApp without losing chats.
            </DialogDescription>
          </DialogHeader>
          <ol className="list-decimal space-y-2 pl-5 text-xs leading-relaxed">
            <li>
              <strong>Back up your chats:</strong> Open WhatsApp → Settings → Chats → Chat backup
              and complete a Google Drive / iCloud backup.
            </li>
            <li>
              <strong>Install WhatsApp Business App (Recommended for existing numbers):</strong>{' '}
              Install the official WhatsApp Business App on the same phone and verify your number
              to migrate your existing chat history automatically.
            </li>
            <li>
              <strong>Connect via Coexistence:</strong> Once active on WhatsApp Business App, return
              to <em>Add WhatsApp Account → Option 1 (Connect WhatsApp Business App)</em> to link
              your number to BusinzCalls while keeping mobile app access.
            </li>
            <li>
              <strong>Alternative — New Dedicated Number:</strong> If you prefer keeping your
              personal number separate, register a dedicated business SIM with{' '}
              <em>Option 2 (Connect a new WhatsApp number)</em>.
            </li>
          </ol>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setAssistedOpen(false)}>
              Close
            </Button>
            <Button
              type="button"
              onClick={() => {
                setAssistedOpen(false);
                setAddOpen(true);
              }}
            >
              Back to Add Account
            </Button>
          </DialogFooter>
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

      {/* Delete WhatsApp Connection Dialog (in-app BusinzCalls design) */}
      <Dialog
        open={!!deleteAccount}
        onOpenChange={(o) => !o && !deletingAccount && setDeleteAccount(null)}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete WhatsApp connection?</DialogTitle>
            <DialogDescription>
              Remove{' '}
              <span className="text-foreground font-medium">
                {deleteAccount?.display_phone_number ||
                  deleteAccount?.display_name ||
                  deleteAccount?.phone_number_id}
              </span>{' '}
              from BusinzCalls. Existing chats are kept safely, and you can re-add this same number anytime.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={deletingAccount}
              onClick={() => setDeleteAccount(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={deletingAccount}
              onClick={() => deleteAccount && void handleDelete(deleteAccount)}
            >
              {deletingAccount && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {isOwner && providerFlags.length > 0 && (
        <div className="border-border border-t px-6 py-4">
          <button
            type="button"
            onClick={() => setProviderFlagsOpen((v) => !v)}
            className="flex w-full items-center justify-between text-left"
          >
            <div>
              <h3 className="text-sm font-semibold">Advanced Provider Settings</h3>
              <p className="text-muted-foreground text-xs">
                Enable or disable messaging providers for this workspace.
              </p>
            </div>
            {providerFlagsOpen ? (
              <ChevronUp className="text-muted-foreground h-4 w-4" />
            ) : (
              <ChevronDown className="text-muted-foreground h-4 w-4" />
            )}
          </button>
          {providerFlagsOpen && (
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {providerFlags.map((pf) => {
                const labelMap: Record<string, string> = {
                  meta_cloud: 'Meta Cloud API',
                  whatsapp_web_manual: 'WhatsApp Coexistence / Manual',
                  assisted_onboarding: 'Assisted Onboarding',
                  mock_qr: 'Mock QR (Dev)',
                  bsp: 'BSP',
                  bsp_360dialog: '360dialog',
                  bsp_twilio: 'Twilio',
                };
                return (
                  <div
                    key={pf.provider_key}
                    className="border-border flex items-center justify-between rounded-md border px-3 py-2 text-xs"
                  >
                    <div>
                      <div className="font-medium">
                        {labelMap[pf.provider_key] ?? pf.provider_key}
                      </div>
                      <div className="text-muted-foreground text-[11px]">
                        {pf.source === 'env_blocked'
                          ? 'Disabled in production environment'
                          : pf.is_enabled
                            ? 'Enabled'
                            : 'Disabled'}
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant={pf.is_enabled ? 'outline' : 'default'}
                      disabled={
                        togglingProvider === pf.provider_key || pf.source === 'env_blocked'
                      }
                      onClick={() => handleToggleProviderFlag(pf.provider_key, !pf.is_enabled)}
                    >
                      {togglingProvider === pf.provider_key && (
                        <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                      )}
                      {pf.is_enabled ? 'Disable' : 'Enable'}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
