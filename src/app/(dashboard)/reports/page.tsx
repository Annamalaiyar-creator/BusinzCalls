'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  Clock,
  Download,
  FileText,
  Loader2,
  Plus,
  Send,
  Save,
  X,
} from 'lucide-react';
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

interface ContactOption {
  id: string;
  name: string | null;
  phone: string | null;
  company?: string | null;
}

interface ReportSettings {
  enabled: boolean;
  sendTimeIst: string;
  recipientPhones: string[];
  fromWhatsappConfigId: string | null;
  crmEndpointPath: string;
  lastSentDateIst: string | null;
  lastSentAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
}

export default function ReportsPage() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [waAccounts, setWaAccounts] = useState<WaAccount[]>([]);
  const [contacts, setContacts] = useState<ContactOption[]>([]);

  const [enabled, setEnabled] = useState(false);
  const [sendTimeIst, setSendTimeIst] = useState('18:30');
  const [recipientPhones, setRecipientPhones] = useState<string[]>([]);
  const [customPhone, setCustomPhone] = useState('');
  const [selectedContactPhone, setSelectedContactPhone] = useState('');
  const [fromWaId, setFromWaId] = useState<string>('default');
  const [crmEndpointPath, setCrmEndpointPath] = useState('/api/external/v1/dispatch/daily-report');
  const [lastStatus, setLastStatus] = useState<string | null>(null);
  const [lastSentAt, setLastSentAt] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [cfgRes, waRes, contactsRes] = await Promise.all([
        fetch('/api/reports/md-dispatch/config'),
        fetch('/api/whatsapp/accounts'),
        fetch('/api/contacts?limit=100'),
      ]);
      if (cfgRes.ok) {
        const cfgJson = (await cfgRes.json()) as { settings: ReportSettings };
        const s = cfgJson.settings;
        setEnabled(s.enabled);
        setSendTimeIst(s.sendTimeIst || '18:30');
        setRecipientPhones(s.recipientPhones ?? []);
        setFromWaId(s.fromWhatsappConfigId || 'default');
        setCrmEndpointPath(s.crmEndpointPath || '/api/external/v1/dispatch/daily-report');
        setLastStatus(s.lastStatus);
        setLastSentAt(s.lastSentAt);
        setLastError(s.lastError);
      }
      if (waRes.ok) {
        const waJson = (await waRes.json()) as { accounts?: WaAccount[] };
        setWaAccounts(waJson.accounts ?? []);
      }
      if (contactsRes.ok) {
        const cJson = (await contactsRes.json()) as { contacts?: ContactOption[] };
        setContacts((cJson.contacts ?? []).filter((c) => Boolean(c.phone)));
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
        body: JSON.stringify({ phones: recipientPhones }),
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
    <div className="mx-auto max-w-4xl space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            MD Daily Dispatch Control Report
          </h1>
          <p className="text-muted-foreground text-sm">
            Generate the 5-page VRMSTRUCTURES Executive Dispatch PDF and schedule automatic daily WhatsApp delivery.
          </p>
        </div>
        <div className="flex items-center gap-2">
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
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Clock className="h-4 w-4" />
            Daily Schedule &amp; WhatsApp Delivery
          </CardTitle>
          <CardDescription>
            Automatically pulls live BOM &amp; Dispatch data from Businz CRM (or sample preview until the CRM endpoint is connected) and sends the PDF every day at your chosen IST time.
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
              <div className="border-border flex items-center justify-between rounded-lg border p-3.5">
                <div>
                  <p className="text-sm font-medium">Enable Daily Auto-Send</p>
                  <p className="text-muted-foreground text-xs">
                    Automatically generate and send the PDF every day at the scheduled IST time.
                  </p>
                </div>
                <Switch checked={enabled} onCheckedChange={setEnabled} />
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label>Daily Send Time (IST)</Label>
                  <Input
                    type="time"
                    value={sendTimeIst}
                    onChange={(e) => setSendTimeIst(e.target.value)}
                  />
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
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <Select
                    value={selectedContactPhone}
                    onValueChange={(val) => {
                      if (val) {
                        addRecipientPhone(val);
                        setSelectedContactPhone('');
                      }
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="Select from Contacts..." />
                    </SelectTrigger>
                    <SelectContent>
                      {contacts.length === 0 ? (
                        <SelectItem value="__none" disabled>
                          No contacts found
                        </SelectItem>
                      ) : (
                        contacts.map((c) => (
                          <SelectItem key={c.id} value={c.phone!}>
                            {c.name || c.phone} ({c.phone})
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>

                  <div className="flex gap-2">
                    <Input
                      value={customPhone}
                      onChange={(e) => setCustomPhone(e.target.value)}
                      placeholder="Or type +919876543210"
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
                </div>

                {recipientPhones.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {recipientPhones.map((phone) => {
                      const contact = contacts.find((c) => c.phone === phone);
                      return (
                        <span
                          key={phone}
                          className="bg-muted text-foreground inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium"
                        >
                          <span>{contact?.name ? `${contact.name} (${phone})` : phone}</span>
                          <button
                            type="button"
                            onClick={() => removeRecipientPhone(phone)}
                            aria-label={`Remove ${phone}`}
                            className="text-muted-foreground hover:text-foreground"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <Label>Businz CRM Dispatch Data Endpoint</Label>
                <Input
                  value={crmEndpointPath}
                  onChange={(e) => setCrmEndpointPath(e.target.value)}
                  placeholder="/api/external/v1/dispatch/daily-report"
                />
                <p className="text-muted-foreground text-xs">
                  Path on your connected Businz_CRM integration. Uses sample data automatically if the CRM endpoint is not live yet.
                </p>
              </div>

              {(lastStatus || lastSentAt || lastError) && (
                <div className="bg-muted/50 space-y-1 rounded-lg border p-3 text-xs">
                  <div className="flex items-center gap-2 font-medium">
                    <FileText className="h-3.5 w-3.5" />
                    Last Delivery Status: <span className="uppercase">{lastStatus ?? 'unknown'}</span>
                  </div>
                  {lastSentAt && (
                    <p className="text-muted-foreground">Last sent: {new Date(lastSentAt).toLocaleString()}</p>
                  )}
                  {lastError && <p className="text-destructive">Error: {lastError}</p>}
                </div>
              )}

              <div className="flex justify-end">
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
    </div>
  );
}
