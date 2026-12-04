'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { toast } from 'sonner';
import {
  Eye,
  EyeOff,
  Copy,
  CheckCircle2,
  XCircle,
  Loader2,
  ExternalLink,
  Zap,
  AlertTriangle,
  RotateCcw,
} from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { WhatsAppAccountsManager } from './whatsapp-accounts';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Switch } from '@/components/ui/switch';
import { SettingsPanelHead } from './settings-panel-head';
import {
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
} from '@/components/ui/accordion';

const MASKED_TOKEN = '••••••••••••••••';

type SanitizedWhatsAppConfig = {
  phone_number_id: string;
  waba_id: string | null;
  status: string | null;
  registered_at: string | null;
  subscribed_apps_at: string | null;
  last_registration_error: string | null;
  mirror_inbound_media: boolean;
  messaging_automation_enabled: boolean;
  voice_calling_enabled: boolean;
  dry_run_mode: boolean;
  has_access_token: boolean;
  has_verify_token: boolean;
};

type StatusBreakdown = {
  api_credentials: string;
  phone_number_access: string;
  messaging_account_access: string;
  phone_registration_status: string;
  webhook_verification: string;
  webhook_event_delivery: string;
  calling_readiness: string;
};

type WebhookLogEntry = {
  id: string;
  phone_number_id: string | null;
  field: string;
  api_version: string | null;
  event_type: string;
  is_test: boolean;
  is_dry_run: boolean;
  status: string;
  summary: Record<string, unknown>;
  created_at: string;
};

type ConnectionStatus = 'connected' | 'disconnected' | 'unknown';
type ResetReason = 'token_corrupted' | 'meta_api_error' | null;

// Meta ids are decimal digit strings — mirrors the server-side check in
// POST /api/whatsapp/config so the obvious paste mistakes get a named
// field before a round-trip.
const META_ID_RE = /^\d+$/;

// `meta` object the config route attaches to every failed Meta call
// (issue #505): what a user quotes to Meta support.
type MetaErrorMeta = {
  code: number | null;
  subcode: number | null;
  fbtrace_id: string | null;
  step: string;
  field?: string | null;
  message?: string | null;
};
type MetaFailure = { message: string; meta: MetaErrorMeta | null };
type WabaSubscription = {
  checked: boolean;
  subscribed: boolean | null;
  app_id_match: boolean | null;
  error?: string;
};

export function WhatsAppConfig() {
  const t = useTranslations('Settings.whatsapp');
  // After multi-user, whatsapp_config is one-row-per-account, not
  // one-row-per-user. We pull `accountId` straight off the auth
  // context and key every read off it — so a teammate who just
  // joined an account sees the inviter's saved config without
  // having to re-enter anything.
  const {
    user,
    accountId,
    loading: authLoading,
    profileLoading,
    canEditSettings,
  } = useAuth();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [showVerifyToken, setShowVerifyToken] = useState(false);
  const [config, setConfig] = useState<SanitizedWhatsAppConfig | null>(null);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>('unknown');
  const [resetReason, setResetReason] = useState<ResetReason>(null);
  const [statusMessage, setStatusMessage] = useState<string>('');
  // Structured details of the last failed Meta call (health check or
  // save) — rendered as small muted text under the actionable message.
  const [statusMeta, setStatusMeta] = useState<MetaErrorMeta | null>(null);
  const [saveFailure, setSaveFailure] = useState<MetaFailure | null>(null);
  const [wabaSubscription, setWabaSubscription] =
    useState<WabaSubscription | null>(null);
  const [statusBreakdown, setStatusBreakdown] =
    useState<StatusBreakdown | null>(null);
  const [graphApiVersion, setGraphApiVersion] = useState<string>('v21.0');
  const [webhookLogs, setWebhookLogs] = useState<WebhookLogEntry[]>([]);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [savingFlag, setSavingFlag] = useState<string | null>(null);
  // Guards against re-hydrating the form when the load effect below
  // re-runs for reasons unrelated to actually switching accounts —
  // e.g. Supabase's onAuthStateChange fires a token refresh (new
  // `user` object, profileLoading flips true/false) when the browser
  // tab regains focus. Without this, that churn calls fetchConfig()
  // again and overwrites whatever the user typed but hadn't saved yet.
  const loadedAccountIdRef = useRef<string | null>(null);

  const [phoneNumberId, setPhoneNumberId] = useState('');
  const [wabaId, setWabaId] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [verifyToken, setVerifyToken] = useState('');
  const [pin, setPin] = useState('');
  const [tokenEdited, setTokenEdited] = useState(false);
  const [verifyEdited, setVerifyEdited] = useState(false);

  // Inbound-media mirror (issue #466). Unlike everything else on this
  // page it is NOT part of handleSave: that path insists on re-entering
  // the access token so it can re-verify with Meta, which is a silly
  // toll to pay for flipping a boolean. The switch writes straight to
  // the row instead — RLS (migration 017) restricts whatsapp_config
  // UPDATE to admins, hence the canEditSettings gate below; without it
  // a viewer's toggle would match zero rows and appear to work.
  const [mirrorMedia, setMirrorMedia] = useState(true);
  const [savingMirror, setSavingMirror] = useState(false);

  // True once /register has succeeded on Meta's side (timestamp set
  // in the row). When false, the saved config is metadata-only and
  // Meta will silently drop every inbound event — that's the
  // multi-number bug that prompted this work.
  const isRegistered = Boolean(config?.registered_at);
  const lastRegistrationError = config?.last_registration_error ?? null;

  const [verifyingRegistration, setVerifyingRegistration] = useState(false);
  type RegistrationProbe = {
    live: boolean;
    checks: Record<string, boolean | null>;
    errors?: string[];
    last_registration_error?: string | null;
    registered_at?: string | null;
    subscribed_apps_at?: string | null;
  };
  const [registrationProbe, setRegistrationProbe] =
    useState<RegistrationProbe | null>(null);

  const webhookUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/api/whatsapp/webhook`
      : '';

  const fetchWebhookLogs = useCallback(async () => {
    setLoadingLogs(true);
    try {
      const res = await fetch('/api/whatsapp/webhook-logs', {
        method: 'GET',
        cache: 'no-store',
      });
      if (!res.ok) return;
      const data = await res.json();
      setWebhookLogs(Array.isArray(data.logs) ? data.logs : []);
    } catch {
      // Non-fatal: logs panel stays empty
    } finally {
      setLoadingLogs(false);
    }
  }, []);

  const fetchConfig = useCallback(async () => {
      setLoading(true);
      try {
        // Load sanitized config metadata + Meta health status from the
        // server API so encrypted/raw secrets never reach the browser.
        const res = await fetch('/api/whatsapp/config', {
          method: 'GET',
          cache: 'no-store',
        });
        const payload = await res.json();
        const safeConfig = (payload.config ?? null) as SanitizedWhatsAppConfig | null;
        if (payload.graph_api_version) {
          setGraphApiVersion(String(payload.graph_api_version));
        }
        setStatusBreakdown(
          (payload.status_breakdown ?? null) as StatusBreakdown | null
        );

        if (safeConfig) {
          setConfig(safeConfig);
          setPhoneNumberId(safeConfig.phone_number_id || '');
          setWabaId(safeConfig.waba_id || '');
          setAccessToken(safeConfig.has_access_token ? MASKED_TOKEN : '');
          setVerifyToken(safeConfig.has_verify_token ? MASKED_TOKEN : '');
          setVerifyEdited(false);
          setPin('');
          setTokenEdited(false);
          setMirrorMedia(safeConfig.mirror_inbound_media !== false);
          void fetchWebhookLogs();
        } else {
          setConfig(null);
          setPhoneNumberId('');
          setWabaId('');
          setAccessToken('');
          setVerifyToken('');
          setPin('');
          setTokenEdited(false);
          setVerifyEdited(false);
          setMirrorMedia(true);
        }
        // Clear any stale probe result when reloading the row.
        setRegistrationProbe(null);

        if (safeConfig) {
          if (payload.connected) {
            setConnectionStatus('connected');
            setResetReason(null);
            setStatusMessage('');
            setStatusMeta(null);
            setWabaSubscription(payload.waba_subscription ?? null);
          } else {
            setConnectionStatus('disconnected');
            setResetReason(
              payload.needs_reset
                ? 'token_corrupted'
                : payload.reason === 'meta_api_error'
                  ? 'meta_api_error'
                  : null
            );
            setStatusMessage(payload.message || '');
            setStatusMeta(payload.meta ?? null);
            setWabaSubscription(null);
          }
        } else {
          setConnectionStatus('disconnected');
          setResetReason(null);
          setStatusMessage('');
          setStatusMeta(null);
          setWabaSubscription(null);
        }
      } catch (err) {
        console.error('fetchConfig error:', err);
        toast.error(t('loadFailed'));
      } finally {
        setLoading(false);
      }
    },
    [fetchWebhookLogs, t]
  );

  async function handleToggleFlag(
    key:
      | 'messaging_automation_enabled'
      | 'voice_calling_enabled'
      | 'dry_run_mode',
    next: boolean
  ) {
    if (!config || savingFlag) return;
    const previous = config[key];
    setConfig({ ...config, [key]: next });
    setSavingFlag(key);
    try {
      const res = await fetch('/api/whatsapp/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [key]: next }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to update setting');
      }
      toast.success('Setting updated');
    } catch (err) {
      setConfig({ ...config, [key]: previous });
      toast.error(err instanceof Error ? err.message : 'Failed to update');
    } finally {
      setSavingFlag(null);
    }
  }

  useEffect(() => {
    // Need both the auth session (`!authLoading`) AND the profile
    // (`!profileLoading`, which carries `accountId`). Without the
    // second guard, the effect would fire with `accountId === null`
    // for the first render window and bail without ever retrying
    // once the profile arrives.
    if (authLoading || profileLoading) return;
    if (!user || !accountId) {
      loadedAccountIdRef.current = null;
      setLoading(false);
      return;
    }
    if (loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    fetchConfig();
  }, [authLoading, profileLoading, user?.id, accountId, fetchConfig]);

  async function handleToggleMirrorMedia(next: boolean) {
    if (!config || !accountId || savingMirror) return;
    // Optimistic — the switch should feel instant; a failure rolls it
    // back rather than leaving the UI ahead of the row.
    const previous = mirrorMedia;
    setMirrorMedia(next);
    setSavingMirror(true);
    try {
      const res = await fetch('/api/whatsapp/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ mirror_inbound_media: next }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        throw new Error(errData?.error || 'Update failed');
      }
      setConfig({ ...config, mirror_inbound_media: next });
    } catch (error) {
      console.error('Failed to update media retention setting:', error);
      setMirrorMedia(previous);
      toast.error(t('mirrorInboundSaveFailed'));
    } finally {
      setSavingMirror(false);
    }
  }

  async function handleSave() {
    if (!phoneNumberId.trim()) {
      toast.error(t('phoneNumberIdRequired'));
      return;
    }
    if (!META_ID_RE.test(phoneNumberId.trim())) {
      toast.error(t('phoneNumberIdNotNumeric'));
      return;
    }
    if (wabaId.trim() && !META_ID_RE.test(wabaId.trim())) {
      toast.error(t('wabaIdNotNumeric'));
      return;
    }
    if (
      !config?.has_access_token &&
      (!accessToken.trim() || accessToken === MASKED_TOKEN || !tokenEdited)
    ) {
      toast.error(t('accessTokenRequired'));
      return;
    }

    try {
      setSaving(true);

      // Always POST through the API — it verifies with Meta and encrypts
      // the access_token server-side with ENCRYPTION_KEY. Skipping this
      // and writing direct to Supabase stores the token in plaintext,
      // which then fails decryption on every subsequent health check.
      const payload: Record<string, unknown> = {
        phone_number_id: phoneNumberId.trim(),
        waba_id: wabaId.trim() || null,
        // Only sent when the user actually typed one. Left out otherwise
        // (undefined is dropped from the JSON body) so the server keeps the
        // stored token instead of nulling it — see resolveVerifyTokenForSave.
        ...(verifyEdited &&
        verifyToken.trim() &&
        verifyToken.trim() !== MASKED_TOKEN
          ? { verify_token: verifyToken.trim() }
          : {}),
        // Optional — only sent when the user filled it in. The server
        // requires it on first save or when changing numbers; for a
        // simple token rotation, leaving it blank skips re-register.
        pin: pin.trim() || null,
      };

      if (tokenEdited && accessToken !== MASKED_TOKEN && accessToken.trim()) {
        payload.access_token = accessToken.trim();
      }

      const res = await fetch('/api/whatsapp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await res.json();

      if (!res.ok) {
        // The route names the failing step and which field to check
        // (issue #505). Keep the details on screen — a toast is too
        // short-lived to copy a trace id out of.
        setSaveFailure({
          message: data.error || t('saveFailed'),
          meta: data.meta ?? null,
        });
        toast.error(data.error || t('saveFailed'), { duration: 10000 });
        setSaving(false);
        return;
      }
      setSaveFailure(null);

      // The route now returns a structured outcome:
      //   * registered=true   → number is live, events will flow
      //   * registered=false  → credentials saved but /register
      //                         failed; UI shows the specific error
      //                         and a retry path. registration_error
      //                         is human-readable from Meta.
      if (data.registered === false && data.registration_error) {
        setSaveFailure({
          message: t('savedButRegistrationFailed', {
            error: data.registration_error,
          }),
          meta: data.meta ?? null,
        });
        toast.error(
          t('savedButRegistrationFailed', { error: data.registration_error }),
          { duration: 12000 }
        );
      } else if (data.registration_skipped) {
        // Credentials saved + verified, but /register was skipped
        // because no PIN was supplied (e.g. a Meta test number).
        // Don't claim the number is "Live" — point at the
        // Registration status banner instead.
        toast.success(t('savedRegistrationSkipped'), { duration: 10000 });
        setPin('');
      } else {
        toast.success(
          data.phone_info?.verified_name
            ? t('liveWithName', { name: data.phone_info.verified_name })
            : t('connectedGeneric')
        );
        // Clear the PIN so subsequent saves don't accidentally
        // re-register (which would void the active subscription if
        // the PIN became stale).
        setPin('');
      }

      if (accountId) await fetchConfig();
    } catch (err) {
      console.error('Save error:', err);
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  async function handleTestConnection() {
    try {
      setTesting(true);
      const res = await fetch('/api/whatsapp/config', { method: 'GET' });
      const payload = await res.json();

      if (payload.connected) {
        setConnectionStatus('connected');
        setResetReason(null);
        setStatusMessage('');
        setStatusMeta(null);
        setWabaSubscription(payload.waba_subscription ?? null);
        toast.success(
          payload.phone_info?.verified_name
            ? t('connectedTo', { name: payload.phone_info.verified_name })
            : t('apiConnectionOk')
        );
      } else {
        setConnectionStatus('disconnected');
        setResetReason(
          payload.needs_reset
            ? 'token_corrupted'
            : payload.reason === 'meta_api_error'
              ? 'meta_api_error'
              : null
        );
        setStatusMessage(payload.message || '');
        setStatusMeta(payload.meta ?? null);
        setWabaSubscription(null);
        toast.error(payload.message || t('apiConnectionFailed'), {
          duration: 10000,
        });
      }
    } catch (err) {
      console.error('Test connection error:', err);
      setConnectionStatus('disconnected');
      toast.error(t('connectionTestFailed'));
    } finally {
      setTesting(false);
    }
  }

  async function handleVerifyRegistration() {
    setVerifyingRegistration(true);
    setRegistrationProbe(null);
    try {
      const res = await fetch('/api/whatsapp/config/verify-registration', {
        method: 'GET',
      });
      const data = (await res.json()) as RegistrationProbe;
      setRegistrationProbe(data);
      if (data.live) {
        toast.success(t('fullyWired'));
      } else {
        toast.error(t('notFullyRegistered'), { duration: 8000 });
      }
      if (accountId) await fetchConfig();
    } catch (err) {
      console.error('verify-registration failed:', err);
      toast.error(t('verifyEndpointUnreachable'));
    } finally {
      setVerifyingRegistration(false);
    }
  }

  async function handleReset() {
    if (!confirm(t('resetConfirm'))) {
      return;
    }

    try {
      setResetting(true);
      const res = await fetch('/api/whatsapp/config', { method: 'DELETE' });
      const data = await res.json();

      if (!res.ok) {
        toast.error(data.error || t('resetFailed'));
        return;
      }

      toast.success(t('resetDone'));
      setConfig(null);
      setPhoneNumberId('');
      setWabaId('');
      setAccessToken('');
      setVerifyToken('');
      setTokenEdited(false);
      setVerifyEdited(false);
      setConnectionStatus('disconnected');
      setResetReason(null);
      setStatusMessage('');
      setStatusMeta(null);
      setSaveFailure(null);
      setWabaSubscription(null);
    } catch (err) {
      console.error('Reset error:', err);
      toast.error(t('resetFailed'));
    } finally {
      setResetting(false);
    }
  }

  function handleCopyWebhookUrl() {
    navigator.clipboard.writeText(webhookUrl);
    toast.success(t('webhookCopied'));
  }

  if (loading) {
    return (
      <section>
        <SettingsPanelHead title={t('title')} description={t('description')} />
        <div className="flex items-center justify-center py-12">
          <Loader2 className="text-primary size-6 animate-spin" />
        </div>
      </section>
    );
  }

  const showResetBanner = resetReason === 'token_corrupted';

  // Step + code + trace id in small muted text, so a user can quote
  // them to Meta support (issue #505). The step names are wire values
  // from the route, shown verbatim.
  const renderMetaDetails = (meta: MetaErrorMeta) => (
    <div className="text-muted-foreground mt-2 space-y-0.5 text-[11px] leading-relaxed break-all">
      <p>
        {t('metaErrorStep')}: <code>{meta.step}</code>
        {meta.code !== null && meta.code !== undefined && (
          <>
            {' · '}
            {t('metaErrorCode')}:{' '}
            <code>
              {meta.code}
              {meta.subcode !== null && meta.subcode !== undefined
                ? `/${meta.subcode}`
                : ''}
            </code>
          </>
        )}
        {meta.fbtrace_id && (
          <>
            {' · '}
            {t('metaErrorTrace')}: <code>{meta.fbtrace_id}</code>
          </>
        )}
      </p>
      {meta.message && (
        <p>
          {t('metaErrorMessage')}: {meta.message}
        </p>
      )}
      <p>{t('metaErrorDetailsHint')}</p>
    </div>
  );

  return (
    <section>
      <SettingsPanelHead title={t('title')} description={t('description')} />
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_300px] xl:items-start">
        {/* Main config form */}
        <div className="space-y-6">
          <WhatsAppAccountsManager />
          {/* Corrupted-token reset banner */}
          {showResetBanner && (
            <Alert className="border-amber-500/30 bg-amber-500/10">
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 size-5 shrink-0 text-amber-700 dark:text-amber-400" />
                <div className="flex-1">
                  <AlertTitle className="mb-1 text-amber-700 dark:text-amber-200">
                    {t('tokenCorrupted')}
                  </AlertTitle>
                  <AlertDescription className="text-sm text-amber-800 dark:text-amber-100/80">
                    {statusMessage}
                  </AlertDescription>
                  <Button
                    onClick={handleReset}
                    disabled={resetting}
                    size="sm"
                    className="mt-3 bg-amber-600 text-white hover:bg-amber-700"
                  >
                    {resetting ? (
                      <>
                        <Loader2 className="size-4 animate-spin" />
                        {t('resetting')}
                      </>
                    ) : (
                      <>
                        <RotateCcw className="size-4" />
                        {t('resetConfig')}
                      </>
                    )}
                  </Button>
                </div>
              </div>
            </Alert>
          )}

          {/* Last save failed — why, which field, and what to quote to Meta */}
          {saveFailure && (
            <Alert className="border-red-500/30 bg-red-500/10">
              <div className="flex items-start gap-3">
                <XCircle className="mt-0.5 size-5 shrink-0 text-red-700 dark:text-red-400" />
                <div className="min-w-0 flex-1">
                  <AlertTitle className="mb-1 text-red-700 dark:text-red-200">
                    {t('lastSaveFailed')}
                  </AlertTitle>
                  <AlertDescription className="text-sm text-red-800 dark:text-red-100/80">
                    {saveFailure.message}
                  </AlertDescription>
                  {saveFailure.meta && renderMetaDetails(saveFailure.meta)}
                </div>
              </div>
            </Alert>
          )}

          {/* Connection Status */}
          <Alert className="bg-card border-border">
            <div className="flex items-center gap-2">
              {connectionStatus === 'connected' ? (
                <CheckCircle2 className="text-primary size-4" />
              ) : (
                <XCircle className="size-4 text-red-500" />
              )}
              <AlertTitle className="text-foreground mb-0">
                {connectionStatus === 'connected'
                  ? t('credentialsValid')
                  : t('notConnected')}
              </AlertTitle>
            </div>
            <AlertDescription className="text-muted-foreground">
              {connectionStatus === 'connected'
                ? t('connectedDesc')
                : statusMessage || t('notConnectedDesc')}
            </AlertDescription>
            {connectionStatus === 'connected' && wabaSubscription?.checked && (
              <p
                className={
                  'mt-1 text-xs ' +
                  (wabaSubscription.subscribed === false
                    ? 'text-amber-700 dark:text-amber-300'
                    : 'text-muted-foreground')
                }
              >
                {wabaSubscription.subscribed === false
                  ? t('wabaNotSubscribed')
                  : wabaSubscription.subscribed === true
                    ? t('wabaSubscribed')
                    : wabaSubscription.error}
              </p>
            )}
            {connectionStatus !== 'connected' &&
              statusMeta &&
              renderMetaDetails(statusMeta)}
          </Alert>

          {/* Separated 7-Dimension Connection Status */}
          {statusBreakdown && (
            <Card>
              <CardHeader className="pb-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="text-foreground text-sm">
                    Connection Diagnostics
                  </CardTitle>
                  <span className="text-muted-foreground rounded bg-muted px-2 py-0.5 font-mono text-[11px]">
                    Outbound Graph API: {graphApiVersion} · Webhook: v27.0
                  </span>
                </div>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {[
                    ['Credentials Saved', statusBreakdown.api_credentials],
                    ['Meta Authentication', statusBreakdown.phone_number_access],
                    [
                      'Business Account Subscription',
                      config?.subscribed_apps_at ? 'subscribed' : 'unverified',
                    ],
                    [
                      'Phone Registration Verification',
                      statusBreakdown.phone_registration_status,
                    ],
                    ['Webhook Verification', statusBreakdown.webhook_verification],
                    [
                      'Webhook Event Delivery',
                      statusBreakdown.webhook_event_delivery,
                    ],
                    [
                      'Messaging Automation',
                      config?.messaging_automation_enabled ? 'enabled' : 'disabled',
                    ],
                    ['Calling Eligibility', statusBreakdown.calling_readiness],
                  ].map(([label, val]) => {
                    const ok =
                      val === 'valid' ||
                      val === 'ok' ||
                      val === 'subscribed' ||
                      val === 'registered_locally' ||
                      val === 'active_on_meta' ||
                      val === 'configured' ||
                      val === 'active';
                    const err = val === 'corrupted' || val === 'invalid' || val === 'error';
                    return (
                      <div
                        key={label}
                        className="border-border flex items-center justify-between rounded-md border px-3 py-1.5 text-xs"
                      >
                        <span className="text-muted-foreground">{label}</span>
                        <span
                          className={
                            'font-mono font-medium ' +
                            (ok
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : err
                                ? 'text-red-700 dark:text-red-400'
                                : 'text-amber-700 dark:text-amber-400')
                          }
                        >
                          {val}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </CardContent>
            </Card>
          )}

          {/* Registration Status — never treat phone lookup alone as proof of registration */}
          {config && (
            <Alert
              className={
                isRegistered
                  ? 'border-emerald-500/30 bg-emerald-500/10'
                  : 'border-amber-500/30 bg-amber-500/10'
              }
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {isRegistered ? (
                    <CheckCircle2 className="size-4 text-emerald-700 dark:text-emerald-400" />
                  ) : (
                    <AlertTriangle className="size-4 text-amber-700 dark:text-amber-400" />
                  )}
                  <AlertTitle
                    className={
                      'mb-0 ' +
                      (isRegistered
                        ? 'text-emerald-700 dark:text-emerald-200'
                        : 'text-amber-700 dark:text-amber-200')
                    }
                  >
                    {isRegistered
                      ? t('registered')
                      : 'Registration status unverified'}
                  </AlertTitle>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleVerifyRegistration}
                  disabled={verifyingRegistration}
                  className="border-border text-foreground hover:bg-muted h-7 bg-transparent"
                >
                  {verifyingRegistration ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <Zap className="size-3.5" />
                  )}
                  {t('verifyWithMeta')}
                </Button>
              </div>
              <AlertDescription className="text-muted-foreground mt-2 text-xs leading-relaxed">
                {isRegistered ? (
                  <span
                    dangerouslySetInnerHTML={{
                      __html: t('subscribedSince', {
                        date: config.registered_at
                          ? new Date(config.registered_at).toLocaleString()
                          : t('unknownDate'),
                      }),
                    }}
                  />
                ) : lastRegistrationError ? (
                  <>
                    {t('lastAttemptFailed')}
                    <span className="text-red-700 dark:text-red-300">
                      &quot;{lastRegistrationError}&quot;
                    </span>
                    . {t('retryHint')}
                  </>
                ) : (
                  <>
                    Meta registration cannot be independently confirmed from
                    local records (phone number lookup alone does not verify
                    inbound registration).
                  </>
                )}
              </AlertDescription>

              {registrationProbe && (
                <div className="border-border bg-card/60 mt-3 space-y-1.5 rounded border px-3 py-2 text-[11px]">
                  <p className="text-foreground font-medium">
                    {t('diagnosticLastRun')}
                    <span
                      className={
                        registrationProbe.live
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-amber-700 dark:text-amber-400'
                      }
                    >
                      {registrationProbe.live ? t('live') : t('notLive')}
                    </span>
                  </p>
                  <ul className="text-muted-foreground space-y-0.5">
                    {Object.entries(registrationProbe.checks).map(([k, v]) => (
                      <li key={k} className="flex items-center gap-1.5">
                        {v === true ? (
                          <CheckCircle2 className="size-3 shrink-0 text-emerald-700 dark:text-emerald-400" />
                        ) : v === false ? (
                          <XCircle className="size-3 shrink-0 text-red-700 dark:text-red-400" />
                        ) : (
                          <span className="border-border size-3 shrink-0 rounded-full border" />
                        )}
                        <code className="text-muted-foreground">{k}</code>
                      </li>
                    ))}
                  </ul>
                  {(registrationProbe.errors ?? []).length > 0 && (
                    <ul className="space-y-0.5 pt-1 text-red-700 dark:text-red-300">
                      {registrationProbe.errors?.map((e, i) => (
                        <li key={i}>• {e}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </Alert>
          )}

          {/* API Credentials */}
          <Card>
            <CardHeader>
              <CardTitle className="text-foreground">
                {t('apiCredentialsTitle')}
              </CardTitle>
              <CardDescription className="text-muted-foreground">
                {t('apiCredentialsDesc')}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label className="text-foreground">{t('phoneNumberId')}</Label>
                <Input
                  placeholder={t('phoneNumberIdPlaceholder')}
                  value={phoneNumberId}
                  onChange={(e) => setPhoneNumberId(e.target.value)}
                  className="text-foreground placeholder:text-muted-foreground"
                />
              </div>

              <div className="space-y-2">
                <Label className="text-foreground">{t('wabaId')}</Label>
                <Input
                  placeholder={t('wabaIdPlaceholder')}
                  value={wabaId}
                  onChange={(e) => setWabaId(e.target.value)}
                  className="text-foreground placeholder:text-muted-foreground"
                />
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <Label className="text-foreground">{t('accessToken')}</Label>
                  {config?.has_access_token && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2 className="size-3" />
                      Saved
                    </span>
                  )}
                </div>
                <div className="relative">
                  <Input
                    type={showToken ? 'text' : 'password'}
                    placeholder={t('accessTokenPlaceholder')}
                    value={accessToken}
                    onChange={(e) => {
                      setAccessToken(e.target.value);
                      setTokenEdited(true);
                    }}
                    onFocus={() => {
                      if (accessToken === MASKED_TOKEN) {
                        setAccessToken('');
                      }
                    }}
                    onBlur={() => {
                      if (!accessToken.trim() && config?.has_access_token) {
                        setAccessToken(MASKED_TOKEN);
                        setTokenEdited(false);
                      }
                    }}
                    className="text-foreground placeholder:text-muted-foreground pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowToken(!showToken)}
                    className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2 transition-colors"
                  >
                    {showToken ? (
                      <EyeOff className="size-4" />
                    ) : (
                      <Eye className="size-4" />
                    )}
                  </button>
                </div>
                {config?.has_access_token && !tokenEdited && (
                  <p className="text-muted-foreground text-xs">
                    {t('tokenHidden')}
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <Label className="text-foreground">
                    {t('webhookVerifyToken')}
                  </Label>
                  {config?.has_verify_token && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2 className="size-3" />
                      Saved
                    </span>
                  )}
                </div>
                <div className="relative">
                  <Input
                    type={showVerifyToken ? 'text' : 'password'}
                    placeholder={t('webhookVerifyTokenPlaceholder')}
                    value={verifyToken}
                    onChange={(e) => {
                      setVerifyToken(e.target.value);
                      setVerifyEdited(true);
                    }}
                    onFocus={() => {
                      if (verifyToken === MASKED_TOKEN) {
                        setVerifyToken('');
                      }
                    }}
                    onBlur={() => {
                      if (!verifyToken.trim() && config?.has_verify_token) {
                        setVerifyToken(MASKED_TOKEN);
                        setVerifyEdited(false);
                      }
                    }}
                    className="text-foreground placeholder:text-muted-foreground pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowVerifyToken(!showVerifyToken)}
                    className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2 transition-colors"
                  >
                    {showVerifyToken ? (
                      <EyeOff className="size-4" />
                    ) : (
                      <Eye className="size-4" />
                    )}
                  </button>
                </div>
                <p className="text-muted-foreground text-xs">
                  {config?.has_verify_token && !verifyEdited
                    ? t('webhookVerifyTokenSaved')
                    : t('webhookVerifyTokenHint')}
                </p>
              </div>

              <div className="space-y-2">
                <Label className="text-foreground">
                  {t('twoStepPin')}
                  <span className="text-muted-foreground ml-1">
                    {t('optional')}
                  </span>
                </Label>
                <Input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  placeholder={t('pinPlaceholder')}
                  value={pin}
                  onChange={(e) =>
                    setPin(e.target.value.replace(/\D/g, '').slice(0, 6))
                  }
                  className="text-foreground placeholder:text-muted-foreground tracking-widest"
                />
                <p className="text-muted-foreground text-xs leading-relaxed">
                  <span dangerouslySetInnerHTML={{ __html: t('pinHint') }} />
                </p>
              </div>
            </CardContent>
          </Card>

          {/* Webhook URL */}
          <Card>
            <CardHeader>
              <CardTitle className="text-foreground">
                {t('webhookTitle')}
              </CardTitle>
              <CardDescription className="text-muted-foreground">
                {t('webhookDesc')}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="space-y-2">
                <Label className="text-foreground">{t('webhookUrl')}</Label>
                <div className="flex gap-2">
                  <Input
                    readOnly
                    value={webhookUrl}
                    className="bg-muted border-border text-muted-foreground font-mono text-sm"
                  />
                  <Button
                    variant="outline"
                    size="icon"
                    onClick={handleCopyWebhookUrl}
                    className="border-border text-muted-foreground hover:text-foreground hover:bg-muted shrink-0"
                  >
                    <Copy className="size-4" />
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Attachment retention. Only meaningful once a number is
            connected, since it governs what the webhook does with
            inbound media. */}
          {config && (
            <Card>
              <CardHeader>
                <CardTitle className="text-foreground">
                  {t('mediaTitle')}
                </CardTitle>
                <CardDescription className="text-muted-foreground">
                  {t('mediaDesc')}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="border-border flex items-center justify-between gap-4 rounded-md border p-3">
                  <div>
                    <p className="text-foreground text-sm font-medium">
                      {t('mirrorInbound')}
                    </p>
                    <p className="text-muted-foreground text-xs">
                      {t('mirrorInboundDesc')}
                    </p>
                    {!mirrorMedia && (
                      <p className="mt-1 text-xs text-amber-600 dark:text-amber-500">
                        {t('mirrorInboundOffWarning')}
                      </p>
                    )}
                  </div>
                  <Switch
                    checked={mirrorMedia}
                    onCheckedChange={handleToggleMirrorMedia}
                    disabled={savingMirror || !canEditSettings}
                    aria-label={t('mirrorInbound')}
                  />
                </div>
              </CardContent>
            </Card>
          )}

          {/* Independent Controls: Messaging Automation, Voice Calling, Dry-Run */}
          {config && (
            <Card>
              <CardHeader>
                <CardTitle className="text-foreground">
                  Automation &amp; Calling Controls
                </CardTitle>
                <CardDescription className="text-muted-foreground">
                  Independent safety switches for auto-replies, voice calling,
                  and webhook dry-run testing.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="border-border flex items-center justify-between gap-4 rounded-md border p-3">
                  <div>
                    <p className="text-foreground text-sm font-medium">
                      Messaging Automation (Auto-Replies)
                    </p>
                    <p className="text-muted-foreground text-xs">
                      When off, inbound messages are saved to the inbox without
                      triggering Flows, Automations, or AI replies.
                    </p>
                  </div>
                  <Switch
                    checked={config.messaging_automation_enabled}
                    onCheckedChange={(v) =>
                      handleToggleFlag('messaging_automation_enabled', v)
                    }
                    disabled={savingFlag !== null || !canEditSettings}
                    aria-label="Messaging Automation"
                  />
                </div>

                <div className="border-border flex items-center justify-between gap-4 rounded-md border p-3">
                  <div>
                    <p className="text-foreground text-sm font-medium">
                      Voice Calling
                    </p>
                    <p className="text-muted-foreground text-xs">
                      Keep disabled until WhatsApp Calling API and WebRTC media
                      handling are configured.
                    </p>
                  </div>
                  <Switch
                    checked={config.voice_calling_enabled}
                    onCheckedChange={(v) =>
                      handleToggleFlag('voice_calling_enabled', v)
                    }
                    disabled={savingFlag !== null || !canEditSettings}
                    aria-label="Voice Calling"
                  />
                </div>

                <div className="border-border flex items-center justify-between gap-4 rounded-md border p-3">
                  <div>
                    <p className="text-foreground text-sm font-medium">
                      Webhook Dry-Run Mode
                    </p>
                    <p className="text-muted-foreground text-xs">
                      Logs sanitized webhook payloads without creating contacts,
                      messages, or triggering replies.
                    </p>
                  </div>
                  <Switch
                    checked={config.dry_run_mode}
                    onCheckedChange={(v) => handleToggleFlag('dry_run_mode', v)}
                    disabled={savingFlag !== null || !canEditSettings}
                    aria-label="Webhook Dry-Run Mode"
                  />
                </div>
              </CardContent>
            </Card>
          )}

          {/* Sanitized Webhook Event Logs */}
          {config && (
            <Card>
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <CardTitle className="text-foreground">
                      Recent Webhook Events (Sanitized)
                    </CardTitle>
                    <CardDescription className="text-muted-foreground">
                      Structural metadata only — no customer message bodies or
                      secrets.
                    </CardDescription>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={fetchWebhookLogs}
                    disabled={loadingLogs}
                  >
                    {loadingLogs ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <RotateCcw className="size-3.5" />
                    )}
                    Refresh
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                {webhookLogs.length === 0 ? (
                  <p className="text-muted-foreground text-xs">
                    No webhook events recorded yet.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {webhookLogs.slice(0, 10).map((log) => (
                      <div
                        key={log.id}
                        className="border-border flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
                      >
                        <div className="flex items-center gap-2">
                          <span className="bg-muted rounded px-1.5 py-0.5 font-mono">
                            {log.field}
                          </span>
                          <span className="text-foreground font-medium">
                            {log.status}
                          </span>
                          {log.is_dry_run && (
                            <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-amber-700 dark:text-amber-400">
                              dry-run
                            </span>
                          )}
                          {log.is_test && (
                            <span className="rounded bg-blue-500/10 px-1.5 py-0.5 text-blue-700 dark:text-blue-400">
                              test
                            </span>
                          )}
                        </div>
                        <span className="text-muted-foreground font-mono text-[11px]">
                          {new Date(log.created_at).toLocaleString()}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {/* Action Buttons */}
          <div className="flex flex-wrap gap-3">
            <Button
              onClick={handleSave}
              disabled={saving}
              className="bg-primary hover:bg-primary-hover text-primary-foreground"
            >
              {saving ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t('saving')}
                </>
              ) : (
                t('saveConfig')
              )}
            </Button>
            <Button
              variant="outline"
              onClick={handleTestConnection}
              disabled={testing || !config}
              className="border-border text-muted-foreground hover:text-foreground hover:bg-muted"
            >
              {testing ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t('testing')}
                </>
              ) : (
                <>
                  <Zap className="size-4" />
                  {t('testConnection')}
                </>
              )}
            </Button>
            {config && (
              <Button
                variant="outline"
                onClick={handleReset}
                disabled={resetting}
                className="border-red-500/30 text-red-700 hover:bg-red-500/10 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300"
              >
                {resetting ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    {t('resetting')}
                  </>
                ) : (
                  <>
                    <RotateCcw className="size-4" />
                    {t('resetConfig')}
                  </>
                )}
              </Button>
            )}
          </div>
        </div>

        {/* Setup Instructions Sidebar */}
        <div>
          <Card>
            <CardHeader>
              <CardTitle className="text-foreground text-base">
                {t('setupInstructions')}
              </CardTitle>
              <CardDescription className="text-muted-foreground">
                {t('setupInstructionsDesc')}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Accordion>
                <AccordionItem className="border-border">
                  <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                    <span className="flex items-center gap-2">
                      <span className="bg-primary text-primary-foreground flex size-5 items-center justify-center rounded-full text-xs font-bold">
                        1
                      </span>
                      {t('step1')}
                    </span>
                  </AccordionTrigger>
                  <AccordionContent className="text-muted-foreground">
                    <ol className="list-inside list-decimal space-y-1 text-sm">
                      <li dangerouslySetInnerHTML={{ __html: t('step1_1') }} />
                      <li>{t('step1_2')}</li>
                      <li>{t('step1_3')}</li>
                      <li>{t('step1_4')}</li>
                    </ol>
                  </AccordionContent>
                </AccordionItem>

                <AccordionItem className="border-border">
                  <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                    <span className="flex items-center gap-2">
                      <span className="bg-primary text-primary-foreground flex size-5 items-center justify-center rounded-full text-xs font-bold">
                        2
                      </span>
                      {t('step2')}
                    </span>
                  </AccordionTrigger>
                  <AccordionContent className="text-muted-foreground">
                    <ol className="list-inside list-decimal space-y-1 text-sm">
                      <li>{t('step2_1')}</li>
                      <li>{t('step2_2')}</li>
                      <li>{t('step2_3')}</li>
                    </ol>
                  </AccordionContent>
                </AccordionItem>

                <AccordionItem className="border-border">
                  <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                    <span className="flex items-center gap-2">
                      <span className="bg-primary text-primary-foreground flex size-5 items-center justify-center rounded-full text-xs font-bold">
                        3
                      </span>
                      {t('step3')}
                    </span>
                  </AccordionTrigger>
                  <AccordionContent className="text-muted-foreground">
                    <ol className="list-inside list-decimal space-y-1 text-sm">
                      <li>{t('step3_1')}</li>
                      <li
                        dangerouslySetInnerHTML={{ __html: t.raw('step3_2') }}
                      />
                      <li
                        dangerouslySetInnerHTML={{ __html: t.raw('step3_3') }}
                      />
                      <li
                        dangerouslySetInnerHTML={{ __html: t.raw('step3_4') }}
                      />
                    </ol>
                  </AccordionContent>
                </AccordionItem>

                <AccordionItem className="border-border">
                  <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                    <span className="flex items-center gap-2">
                      <span className="bg-primary text-primary-foreground flex size-5 items-center justify-center rounded-full text-xs font-bold">
                        4
                      </span>
                      {t('step4')}
                    </span>
                  </AccordionTrigger>
                  <AccordionContent className="text-muted-foreground">
                    <ol className="list-inside list-decimal space-y-1 text-sm">
                      <li>{t('step4_1')}</li>
                      <li>{t('step4_2')}</li>
                      <li
                        dangerouslySetInnerHTML={{ __html: t.raw('step4_3') }}
                      />
                      <li
                        dangerouslySetInnerHTML={{ __html: t.raw('step4_4') }}
                      />
                      <li>{t('step4_5')}</li>
                    </ol>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>

              <div className="border-border mt-4 border-t pt-4">
                <a
                  href="https://developers.facebook.com/docs/whatsapp/cloud-api/get-started"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary hover:text-primary/80 inline-flex items-center gap-1.5 text-sm transition-colors"
                >
                  <ExternalLink className="size-3.5" />
                  {t('metaDocs')}
                </a>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </section>
  );
}
