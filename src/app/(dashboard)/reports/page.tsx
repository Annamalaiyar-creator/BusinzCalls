'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  Activity,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  FileText,
  Loader2,
  Plus,
  Send,
  Save,
  X,
  AlertCircle,
} from 'lucide-react';
import MonitoringPage from '@/app/(dashboard)/monitoring/page';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

interface WaAccount {
  id: string;
  display_name: string | null;
  display_phone_number: string | null;
}

interface ReportSettings {
  enabled: boolean;
  sendTimeIst: string;
  recipientPhones: string[];
  fromWhatsappConfigId: string | null;
  crmEndpointPath: string;
  deliveryMode: 'document' | 'template';
  lastSentDateIst: string | null;
  lastSentAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
}

export default function ReportsPage() {
  const [activeTab, setActiveTab] = useState<'reports' | 'monitoring'>('reports');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [waAccounts, setWaAccounts] = useState<WaAccount[]>([]);

  const [enabled, setEnabled] = useState(false);
  const [sendTimeIst, setSendTimeIst] = useState('18:30');
  const [recipientPhones, setRecipientPhones] = useState<string[]>([]);
  const [customPhone, setCustomPhone] = useState('');
  const [fromWaId, setFromWaId] = useState<string>('default');
  const [crmEndpointPath, setCrmEndpointPath] = useState('/api/external/v1/dispatch/daily-report');
  const [deliveryMode, setDeliveryMode] = useState<'document' | 'template'>('document');
  const [lastStatus, setLastStatus] = useState<string | null>(null);
  const [lastSentAt, setLastSentAt] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [cfgRes, waRes] = await Promise.all([
        fetch('/api/reports/md-dispatch/config'),
        fetch('/api/whatsapp/accounts'),
      ]);
      if (cfgRes.ok) {
        const cfgJson = (await cfgRes.json()) as { settings: ReportSettings };
        const s = cfgJson.settings;
        setEnabled(s.enabled);
        setSendTimeIst(s.sendTimeIst || '18:30');
        setRecipientPhones(s.recipientPhones ?? []);
        setFromWaId(s.fromWhatsappConfigId || 'default');
        setCrmEndpointPath(s.crmEndpointPath || '/api/external/v1/dispatch/daily-report');
        setDeliveryMode(s.deliveryMode === 'template' ? 'template' : 'document');
        setLastStatus(s.lastStatus);
        setLastSentAt(s.lastSentAt);
        setLastError(s.lastError);
      }
      if (waRes.ok) {
        const waJson = (await waRes.json()) as { accounts?: WaAccount[] };
        setWaAccounts(waJson.accounts ?? []);
      }
    } catch {
      toast.error('Failed to load report settings.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const addRecipientPhone = (raw: string) => {
    const cleaned = raw.trim();
    if (!cleaned) return;
    const normalized = cleaned.startsWith('+') ? cleaned : `+${cleaned.replace(/\D/g, '')}`;
    if (!recipientPhones.includes(normalized)) {
      setRecipientPhones((prev) => [...prev, normalized]);
    }
  };

  const removeRecipientPhone = (phone: string) => {
    setRecipientPhones((prev) => prev.filter((p) => p !== phone));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/reports/md-dispatch/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled,
          sendTimeIst,
          recipientPhones,
          fromWhatsappConfigId: fromWaId === 'default' ? null : fromWaId,
          crmEndpointPath: crmEndpointPath.trim(),
          deliveryMode,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error ?? 'Failed to save schedule.');
        return;
      }
      toast.success('Daily dispatch report schedule saved.');
      await loadData();
    } catch {
      toast.error('Network error while saving schedule.');
    } finally {
      setSaving(false);
    }
  };

  const handleSendNow = async () => {
    if (recipientPhones.length === 0) {
      toast.error('Select or add at least one recipient WhatsApp number first.');
      return;
    }
    setSending(true);
    try {
      const res = await fetch('/api/reports/md-dispatch/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phones: recipientPhones, deliveryMode }),
      });
      const data = (await res.json()) as {
        sentCount?: number;
        isSample?: boolean;
        errors?: string[];
        error?: string;
      };
      if (!res.ok) {
        toast.error(data.error ?? 'Failed to send report.');
        return;
      }
      if ((data.sentCount ?? 0) > 0) {
        toast.success(
          `Sent ${data.isSample ? 'sample ' : ''}PDF report to ${data.sentCount} recipient(s).`
        );
      } else {
        toast.error(data.errors?.[0] ?? 'Could not send report.');
      }
      await loadData();
    } catch {
      toast.error('Network error while sending report.');
    } finally {
      setSending(false);
    }
  };

  const handleDownloadPdf = () => {
    window.open('/api/reports/md-dispatch/pdf', '_blank', 'noopener,noreferrer');
  };

  const selectedWa = waAccounts.find((w) => w.id === fromWaId);
  const selectedWaLabel =
    fromWaId === 'default'
      ? 'Workspace Default Number'
      : selectedWa
        ? `${selectedWa.display_name || selectedWa.display_phone_number || selectedWa.id}${
            selectedWa.display_phone_number ? ` (${selectedWa.display_phone_number})` : ''
          }`
        : 'Workspace Default Number';

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">
            {activeTab === 'reports' ? 'Reports' : 'Monitoring'}
          </h1>
          <p className="text-muted-foreground mt-1 text-sm">
            {activeTab === 'reports'
              ? 'MD Daily Dispatch Control PDF powered by live Businz CRM BOMs, scheduled daily in IST.'
              : 'Live AI control modes, active human takeovers, and WhatsApp account status.'}
          </p>
        </div>
        {activeTab === 'reports' && (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" onClick={handleDownloadPdf}>
              <Download className="mr-2 h-4 w-4" />
              Download PDF
            </Button>
            <Button onClick={handleSendNow} disabled={sending || loading}>
              {sending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Send className="mr-2 h-4 w-4" />
              )}
              Send Now on WhatsApp
            </Button>
          </div>
        )}
      </div>

      {/* Pill filter */}
      <div className="bg-muted/60 border-border inline-flex h-auto gap-1 rounded-xl border p-1">
        <button
          type="button"
          onClick={() => setActiveTab('reports')}
          className={`inline-flex items-center rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors ${
            activeTab === 'reports'
              ? 'bg-background text-foreground shadow-xs'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          <FileText className="mr-1.5 h-3.5 w-3.5" />
          Reports
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('monitoring')}
          className={`inline-flex items-center rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors ${
            activeTab === 'monitoring'
              ? 'bg-background text-foreground shadow-xs'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          <Activity className="mr-1.5 h-3.5 w-3.5" />
          Monitoring
        </button>
      </div>

      {activeTab === 'monitoring' ? (
        <MonitoringPage />
      ) : (
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Clock className="h-4 w-4" />
              Daily Schedule &amp; WhatsApp Delivery
            </CardTitle>
            <CardDescription>
              Choose when the report generates and which WhatsApp numbers send and receive it.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            {loading ? (
              <div className="text-muted-foreground flex items-center gap-2 text-sm">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading schedule settings...
              </div>
            ) : (
              <>
                <div className="border-border bg-muted/20 flex items-center justify-between rounded-lg border p-4">
                  <div>
                    <p className="text-sm font-medium">Enable Daily Auto-Send</p>
                    <p className="text-muted-foreground text-xs">
                      Automatically generate and deliver the PDF every day at your IST time.
                    </p>
                  </div>
                  <Switch checked={enabled} onCheckedChange={setEnabled} />
                </div>

                <div className="border-border bg-muted/20 flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <p className="text-sm font-medium">Send As</p>
                    <p className="text-muted-foreground text-xs">
                      {deliveryMode === 'document'
                        ? 'Free normal PDF message (works inside the 24-hour reply window, no Meta template charge).'
                        : 'Approved Meta template (works outside 24 hours; requires Meta payment method).'}
                    </p>
                  </div>
                  <div className="bg-muted inline-flex shrink-0 rounded-lg border p-1">
                    <button
                      type="button"
                      onClick={() => setDeliveryMode('document')}
                      className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                        deliveryMode === 'document'
                          ? 'bg-background text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      Normal Message
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeliveryMode('template')}
                      className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                        deliveryMode === 'template'
                          ? 'bg-background text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      Template
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label>Daily Send Time (IST)</Label>
                    {(() => {
                      const [rawH, rawM] = (sendTimeIst || '18:30').split(':');
                      const h24 = Number(rawH) || 0;
                      const period = h24 >= 12 ? 'PM' : 'AM';
                      const h12 = String(h24 % 12 === 0 ? 12 : h24 % 12).padStart(2, '0');
                      const minute = String(Math.max(0, Math.min(59, Number(rawM) || 0))).padStart(2, '0');
                      const updateTime = (nextH12: string, nextMin: string, nextPeriod: string) => {
                        let hh = Number(nextH12) % 12;
                        if (nextPeriod === 'PM') hh += 12;
                        setSendTimeIst(`${String(hh).padStart(2, '0')}:${nextMin}`);
                      };
                      return (
                        <div className="grid grid-cols-3 gap-2">
                          <Select value={h12} onValueChange={(v) => v && updateTime(v, minute, period)}>
                            <SelectTrigger className="w-full">
                              <SelectValue>{h12}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              {Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0')).map((h) => (
                                <SelectItem key={h} value={h}>
                                  {h}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Select value={minute} onValueChange={(v) => v && updateTime(h12, v, period)}>
                            <SelectTrigger className="w-full">
                              <SelectValue>{minute}</SelectValue>
                            </SelectTrigger>
                            <SelectContent className="max-h-60">
                              {Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0')).map((m) => (
                                <SelectItem key={m} value={m}>
                                  {m}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Select value={period} onValueChange={(v) => v && updateTime(h12, minute, v)}>
                            <SelectTrigger className="w-full">
                              <SelectValue>{period}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="AM">AM</SelectItem>
                              <SelectItem value="PM">PM</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      );
                    })()}
                  </div>

                  <div className="space-y-1.5">
                    <Label>Send From WhatsApp Number</Label>
                    <Select value={fromWaId} onValueChange={(v) => setFromWaId(v ?? 'default')}>
                      <SelectTrigger className="w-full">
                        <SelectValue>{selectedWaLabel}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="default">Workspace Default Number</SelectItem>
                        {waAccounts.map((wa) => (
                          <SelectItem key={wa.id} value={wa.id}>
                            {wa.display_name || wa.display_phone_number || wa.id}
                            {wa.display_phone_number ? ` (${wa.display_phone_number})` : ''}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="space-y-2.5">
                  <Label>CEO / MD Recipient WhatsApp Number(s)</Label>
                  <div className="flex gap-2">
                    <Input
                      value={customPhone}
                      onChange={(e) => setCustomPhone(e.target.value)}
                      placeholder="Enter phone number"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          addRecipientPhone(customPhone);
                          setCustomPhone('');
                        }
                      }}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        addRecipientPhone(customPhone);
                        setCustomPhone('');
                      }}
                      disabled={!customPhone.trim()}
                    >
                      <Plus className="mr-1 h-4 w-4" />
                      Add
                    </Button>
                  </div>

                  {recipientPhones.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {recipientPhones.map((phone) => (
                        <span
                          key={phone}
                          className="bg-muted text-foreground inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium"
                        >
                          <span>{phone}</span>
                          <button
                            type="button"
                            onClick={() => removeRecipientPhone(phone)}
                            aria-label={`Remove ${phone}`}
                            className="text-muted-foreground hover:text-foreground"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="border-border border-t pt-3">
                  <button
                    type="button"
                    onClick={() => setShowAdvanced((v) => !v)}
                    className="text-muted-foreground hover:text-foreground flex w-full items-center justify-between text-xs font-medium"
                  >
                    <span>Advanced CRM Data Source</span>
                    {showAdvanced ? (
                      <ChevronUp className="h-4 w-4" />
                    ) : (
                      <ChevronDown className="h-4 w-4" />
                    )}
                  </button>
                  {showAdvanced && (
                    <div className="mt-3 space-y-1.5">
                      <Label className="text-xs">Businz CRM Dispatch Data Endpoint</Label>
                      <Input
                        value={crmEndpointPath}
                        onChange={(e) => setCrmEndpointPath(e.target.value)}
                        placeholder="Enter endpoint path"
                      />
                    </div>
                  )}
                </div>

                <div className="flex justify-end pt-1">
                  <Button onClick={handleSave} disabled={saving}>
                    {saving ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <Save className="mr-2 h-4 w-4" />
                    )}
                    Save Schedule
                  </Button>
                </div>
              </>
            )}
          </CardContent>
        </Card>

        <div className="space-y-4">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base">
                <FileText className="h-4 w-4" />
                Report Structure (5 Pages)
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2.5 text-xs">
              <div className="bg-muted/40 rounded-md p-2.5">
                <p className="font-medium">1. Executive Dashboard</p>
                <p className="text-muted-foreground">Plan achievement %, Dispatch performance, Overdue movement, Value at risk.</p>
              </div>
              <div className="bg-muted/40 rounded-md p-2.5">
                <p className="font-medium">2. Management Focus &amp; Readiness</p>
                <p className="text-muted-foreground">Ageing exposure, Department accountability, MD decisions, 7-day trend.</p>
              </div>
              <div className="bg-muted/40 rounded-md p-2.5">
                <p className="font-medium">3–4. Today&apos;s BOM Grid</p>
                <p className="text-muted-foreground">All active BOMs with promised dispatch date, status, and reason.</p>
              </div>
              <div className="bg-muted/40 rounded-md p-2.5">
                <p className="font-medium">5. Open Dispatch Exceptions</p>
                <p className="text-muted-foreground">Grouped by delay severity (7+ days critical, 4–6, 1–3, missed today).</p>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Delivery Status</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-xs">
              {lastStatus === 'sent' ? (
                <div className="flex items-center gap-2 font-medium text-emerald-600 dark:text-emerald-400">
                  <CheckCircle2 className="h-4 w-4" />
                  <span>Last delivery: SENT</span>
                </div>
              ) : lastStatus ? (
                <div className="text-destructive flex items-center gap-2 font-medium">
                  <AlertCircle className="h-4 w-4" />
                  <span>Last delivery: {lastStatus.toUpperCase()}</span>
                </div>
              ) : (
                <p className="text-muted-foreground">No deliveries recorded yet.</p>
              )}
              {lastSentAt && (
                <p className="text-muted-foreground">
                  Last run: {new Date(lastSentAt).toLocaleString()}
                </p>
              )}
              {lastError && <p className="text-destructive break-words">{lastError}</p>}
            </CardContent>
          </Card>
        </div>
      </div>
      )}
    </div>
  );
}
