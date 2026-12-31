'use client';

import { useEffect, useState } from 'react';
import {
  Phone,
  PhoneIncoming,
  PhoneOutgoing,
  PhoneOff,
  Bot,
  Users,
  ShieldCheck,
  Code2,
  Loader2,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Volume2,
  FileText,
} from 'lucide-react';
import { toast } from 'sonner';

type RoutingMode = 'human' | 'ai' | 'hybrid';
type FallbackMode = 'ai' | 'queue' | 'voicemail' | 'callback';

interface CallingSettings {
  routingMode: RoutingMode;
  noAgentFallback: FallbackMode;
  consentEnabled: boolean;
  consentText: string;
  consentAudioUrl: string | null;
  autoGrantCallbackPermission: boolean;
}

interface CallRow {
  id: string;
  direction: 'inbound' | 'outbound';
  channel: 'whatsapp' | 'pstn';
  handledBy: RoutingMode;
  toNumber: string;
  fromNumber: string | null;
  message: string;
  status: string | null;
  durationSeconds: number | null;
  recordingUrl: string | null;
  transcript: string | null;
  summary: string | null;
  contactName: string | null;
  isVip?: boolean;
  doNotCall?: boolean;
  createdAt: string;
}

const DEFAULT_SETTINGS: CallingSettings = {
  routingMode: 'human',
  noAgentFallback: 'ai',
  consentEnabled: true,
  consentText: 'This call may be recorded for quality and training purposes.',
  consentAudioUrl: null,
  autoGrantCallbackPermission: true,
};

export default function CallsPage() {
  const [tab, setTab] = useState<'history' | 'settings' | 'api'>('history');
  const [calls, setCalls] = useState<CallRow[]>([]);
  const [settings, setSettings] = useState<CallingSettings>(DEFAULT_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [calling, setCalling] = useState(false);
  const [selectedCall, setSelectedCall] = useState<CallRow | null>(null);
  const [dialNumber, setDialNumber] = useState('');
  const [dialNote, setDialNote] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function loadAll() {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [cRes, sRes] = await Promise.all([
        fetch('/api/voice/calls', { cache: 'no-store' }),
        fetch('/api/voice/settings', { cache: 'no-store' }),
      ]);
      if (cRes.ok) {
        const cJson = (await cRes.json()) as { calls?: CallRow[] };
        setCalls(cJson.calls ?? []);
      }
      if (sRes.ok) {
        const sJson = (await sRes.json()) as { settings?: CallingSettings };
        if (sJson.settings) setSettings(sJson.settings);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load calling data');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadAll();
  }, []);

  async function saveSettings() {
    setSaving(true);
    try {
      const res = await fetch('/api/voice/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      const json = (await res.json()) as { settings?: CallingSettings; error?: string };
      if (!res.ok) throw new Error(json.error || 'Could not save calling settings.');
      if (json.settings) setSettings(json.settings);
      toast.success('Calling settings saved.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Save failed.');
    } finally {
      setSaving(false);
    }
  }

  async function placeCall() {
    if (!dialNumber.trim()) {
      toast.error('Enter a phone number with country code (e.g. +919876543210).');
      return;
    }
    setCalling(true);
    try {
      const res = await fetch('/api/voice/calls', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toNumber: dialNumber.trim(),
          message: dialNote.trim() || 'Outbound WhatsApp call',
          handledBy: settings.routingMode,
        }),
      });
      const json = (await res.json()) as { call?: CallRow; error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to initiate call.');
      toast.success(
        json.call?.status === 'awaiting_permission'
          ? 'Call queued — customer needs to grant call permission first.'
          : 'Outbound WhatsApp call initiated.'
      );
      setDialNumber('');
      setDialNote('');
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Call failed.');
    } finally {
      setCalling(false);
    }
  }

  async function runCallAction(callId: string, action: 'accept' | 'reject' | 'terminate' | 'transfer') {
    try {
      const res = await fetch(`/api/voice/calls/${callId}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const json = (await res.json()) as { call?: CallRow; error?: string };
      if (!res.ok) throw new Error(json.error || `Failed to ${action} call.`);
      toast.success(`Call ${action}ed.`);
      if (json.call) {
        setCalls((prev) => prev.map((c) => (c.id === callId ? json.call! : c)));
        if (selectedCall?.id === callId) setSelectedCall(json.call);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Action failed.');
    }
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            WhatsApp Call Center
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Inbound &amp; outbound WhatsApp Cloud Calling, Hybrid AI routing, recordings, and REST API.
          </p>
        </div>
        <button
          onClick={() => void loadAll()}
          className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm font-medium text-foreground hover:bg-muted"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {/* Tabs */}
      <div className="flex gap-2 border-b border-border">
        {[
          { id: 'history', label: 'Call Log', icon: Phone },
          { id: 'settings', label: 'Routing & Consent', icon: ShieldCheck },
          { id: 'api', label: 'API & Playground', icon: Code2 },
        ].map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              onClick={() => setTab(item.id as 'history' | 'settings' | 'api')}
              className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-medium transition-colors ${
                active
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              <Icon className="h-4 w-4" />
              {item.label}
            </button>
          );
        })}
      </div>

      {errorMsg && (
        <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <AlertCircle className="h-4 w-4 shrink-0" />
          {errorMsg}
        </div>
      )}

      {tab === 'history' && (
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="space-y-4 lg:col-span-2">
            {/* Quick Outbound Dialer */}
            <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
              <h2 className="text-sm font-semibold text-foreground">Place Outbound WhatsApp Call</h2>
              <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                <input
                  value={dialNumber}
                  onChange={(e) => setDialNumber(e.target.value)}
                  placeholder="+919876543210"
                  className="flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm"
                />
                <input
                  value={dialNote}
                  onChange={(e) => setDialNote(e.target.value)}
                  placeholder="Purpose / AI instructions (optional)"
                  className="flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm"
                />
                <button
                  onClick={() => void placeCall()}
                  disabled={calling}
                  className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                >
                  {calling ? <Loader2 className="h-4 w-4 animate-spin" /> : <PhoneOutgoing className="h-4 w-4" />}
                  Call
                </button>
              </div>
            </div>

            {/* Call List */}
            <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
              <div className="border-b border-border px-4 py-3 text-sm font-semibold text-foreground">
                Recent Calls ({calls.length})
              </div>
              {loading ? (
                <div className="flex items-center justify-center py-12 text-sm text-muted-foreground">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading calls...
                </div>
              ) : calls.length === 0 ? (
                <div className="px-4 py-12 text-center text-sm text-muted-foreground">
                  No WhatsApp calls logged yet. Inbound calls and outbound calls will appear here automatically.
                </div>
              ) : (
                <div className="divide-y divide-border">
                  {calls.map((call) => (
                    <button
                      key={call.id}
                      onClick={() => setSelectedCall(call)}
                      className={`flex w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-muted/50 ${
                        selectedCall?.id === call.id ? 'bg-primary-soft/50' : ''
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-muted">
                          {call.direction === 'inbound' ? (
                            <PhoneIncoming className="h-4 w-4 text-emerald-600" />
                          ) : (
                            <PhoneOutgoing className="h-4 w-4 text-primary" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 truncate text-sm font-medium text-foreground">
                            <span>{call.contactName || call.toNumber}</span>
                            {call.isVip && (
                              <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                                VIP
                              </span>
                            )}
                          </div>
                          <div className="truncate text-xs text-muted-foreground">
                            {call.channel.toUpperCase()} · {call.handledBy.toUpperCase()} · {call.status || 'unknown'}
                          </div>
                        </div>
                      </div>
                      <div className="shrink-0 text-right text-xs text-muted-foreground">
                        <div>{call.durationSeconds ? `${call.durationSeconds}s` : '-'}</div>
                        <div>{new Date(call.createdAt).toLocaleString()}</div>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Detail Panel */}
          <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
            <h2 className="text-sm font-semibold text-foreground">Call Details</h2>
            {!selectedCall ? (
              <p className="mt-4 text-sm text-muted-foreground">
                Select a call to view recording, Whisper transcript, AI summary, and live call actions.
              </p>
            ) : (
              <div className="mt-4 space-y-4 text-sm">
                <div>
                  <div className="font-medium text-foreground">
                    {selectedCall.contactName || selectedCall.toNumber}
                  </div>
                  <div className="text-xs text-muted-foreground">{selectedCall.toNumber}</div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    onClick={() => void runCallAction(selectedCall.id, 'accept')}
                    className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
                  >
                    Accept
                  </button>
                  <button
                    onClick={() => void runCallAction(selectedCall.id, 'transfer')}
                    className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
                  >
                    Transfer
                  </button>
                  <button
                    onClick={() => void runCallAction(selectedCall.id, 'terminate')}
                    className="inline-flex items-center gap-1 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
                  >
                    <PhoneOff className="h-3.5 w-3.5" /> End
                  </button>
                </div>
                {selectedCall.recordingUrl && (
                  <div className="space-y-1">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                      <Volume2 className="h-3.5 w-3.5" /> Recording
                    </div>
                    <audio controls src={selectedCall.recordingUrl} className="w-full" />
                  </div>
                )}
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <FileText className="h-3.5 w-3.5" /> AI Summary
                  </div>
                  <p className="rounded-lg bg-muted p-2.5 text-xs text-foreground">
                    {selectedCall.summary || 'No summary generated yet.'}
                  </p>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Transcript</div>
                  <p className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg bg-muted p-2.5 text-xs text-foreground">
                    {selectedCall.transcript || 'No transcript available yet.'}
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'settings' && (
        <div className="max-w-2xl space-y-6 rounded-xl border border-border bg-card p-6 shadow-sm">
          <div>
            <h2 className="text-base font-semibold text-foreground">Call Routing Mode</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Choose who answers incoming WhatsApp calls first.
            </p>
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              {[
                { id: 'human', label: 'Human', desc: 'Ring online agents', icon: Users },
                { id: 'ai', label: 'AI Agent', desc: 'Fully autonomous AI', icon: Bot },
                { id: 'hybrid', label: 'Hybrid', desc: 'AI first, transfer to human', icon: CheckCircle2 },
              ].map((mode) => {
                const Icon = mode.icon;
                const active = settings.routingMode === mode.id;
                return (
                  <button
                    key={mode.id}
                    onClick={() => setSettings({ ...settings, routingMode: mode.id as RoutingMode })}
                    className={`rounded-xl border p-3 text-left transition ${
                      active ? 'border-primary bg-primary-soft/40' : 'border-border hover:bg-muted/40'
                    }`}
                  >
                    <Icon className={`h-4 w-4 ${active ? 'text-primary' : 'text-muted-foreground'}`} />
                    <div className="mt-2 text-sm font-semibold text-foreground">{mode.label}</div>
                    <div className="text-xs text-muted-foreground">{mode.desc}</div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="text-xs font-medium text-foreground">No-Agent Fallback</label>
              <select
                value={settings.noAgentFallback}
                onChange={(e) =>
                  setSettings({ ...settings, noAgentFallback: e.target.value as FallbackMode })
                }
                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm"
              >
                <option value="ai">AI Agent</option>
                <option value="queue">Wait in Queue</option>
                <option value="voicemail">Voicemail</option>
                <option value="callback">Callback Request</option>
              </select>
            </div>
            <label className="flex items-center gap-2 pt-5 text-sm text-foreground">
              <input
                type="checkbox"
                checked={settings.autoGrantCallbackPermission}
                onChange={(e) =>
                  setSettings({ ...settings, autoGrantCallbackPermission: e.target.checked })
                }
              />
              Auto-grant 7-day callback permission
            </label>
          </div>

          <div className="space-y-3 border-t border-border pt-4">
            <label className="flex items-center gap-2 text-sm font-medium text-foreground">
              <input
                type="checkbox"
                checked={settings.consentEnabled}
                onChange={(e) => setSettings({ ...settings, consentEnabled: e.target.checked })}
              />
              Mandatory Recording-Consent Announcement
            </label>
            <textarea
              value={settings.consentText}
              onChange={(e) => setSettings({ ...settings, consentText: e.target.value })}
              rows={2}
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm"
              placeholder="This call may be recorded..."
            />
            <input
              value={settings.consentAudioUrl ?? ''}
              onChange={(e) =>
                setSettings({ ...settings, consentAudioUrl: e.target.value || null })
              }
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm"
              placeholder="Optional custom audio URL (MP3/WAV/OGG, https://...)"
            />
          </div>

          <button
            onClick={() => void saveSettings()}
            disabled={saving}
            className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            Save Calling Settings
          </button>
        </div>
      )}

      {tab === 'api' && (
        <div className="space-y-4 rounded-xl border border-border bg-card p-6 shadow-sm">
          <h2 className="text-base font-semibold text-foreground">External Voice REST API</h2>
          <p className="text-sm text-muted-foreground">
            Authenticate with your workspace API key (`Authorization: Bearer &lt;API_KEY&gt;`).
          </p>
          <div className="space-y-2">
            <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Outbound AI / Human Call
            </div>
            <pre className="overflow-x-auto rounded-lg bg-muted p-3 text-xs text-foreground">
{`curl -X POST https://calls.businz.com/api/v1/calls/outbound \\
  -H "Authorization: Bearer YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "toNumber": "+919876543210",
    "agentType": "ai",
    "instructions": "Confirm the customer delivery slot",
    "callerLanguage": "auto"
  }'`}
            </pre>
          </div>
          <div className="space-y-2">
            <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Announcement Call (Audio URL up to 16 MB or Script)
            </div>
            <pre className="overflow-x-auto rounded-lg bg-muted p-3 text-xs text-foreground">
{`curl -X POST https://calls.businz.com/api/v1/calls/announce \\
  -H "Authorization: Bearer YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "toNumber": "+919876543210",
    "script": "Your order has been dispatched today.",
    "afterPlayback": "hangup"
  }'`}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
