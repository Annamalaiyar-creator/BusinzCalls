'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  Ban,
  CheckCircle2,
  Compass,
  Globe,
  Loader2,
  Mail,
  MessageSquare,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Send,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

interface WaAccount {
  id: string;
  label: string | null;
  display_phone_number: string | null;
}

interface OutreachSettings {
  accountId: string;
  enabled: boolean;
  dailyWhatsappLimit: number;
  dailyEmailLimit: number;
  fromWhatsappConfigId: string | null;
  whatsappTemplateName: string;
  whatsappTemplateLanguage: string;
  emailProvider: 'smtp' | 'resend';
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  hasSmtpPass: boolean;
  hasResendKey: boolean;
  fromEmail: string;
  fromName: string;
  icpDescription: string;
  offerPitch: string;
  whatsappSentToday: number;
  emailSentToday: number;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
}

interface OutreachProspect {
  id: string;
  companyName: string;
  website: string | null;
  contactName: string | null;
  email: string | null;
  phone: string | null;
  industry: string | null;
  location: string | null;
  source: string;
  researchSummary: string | null;
  buyingSignals: string | null;
  draftEmailSubject: string | null;
  draftEmailBody: string | null;
  draftWhatsappText: string | null;
  status: 'new' | 'researched' | 'drafted' | 'sent' | 'replied' | 'opted_out' | 'failed';
  channelSent: string | null;
  lastError: string | null;
  sentAt: string | null;
}

type TabKey = 'prospects' | 'discover' | 'setup';

const STATUS_BADGES: Record<OutreachProspect['status'], string> = {
  new: 'bg-slate-100 text-slate-700',
  researched: 'bg-blue-50 text-blue-700',
  drafted: 'bg-amber-50 text-amber-700',
  sent: 'bg-emerald-50 text-emerald-700',
  replied: 'bg-purple-50 text-purple-700',
  opted_out: 'bg-zinc-100 text-zinc-500',
  failed: 'bg-red-50 text-red-700',
};

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function parseCsvLines(text: string): Array<{
  companyName: string;
  website?: string;
  contactName?: string;
  email?: string;
  phone?: string;
  industry?: string;
  location?: string;
}> {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];
  const rows = lines.map(parseCsvLine);
  const firstLower = rows[0].map((c) => c.toLowerCase());
  const hasHeader = firstLower.some((c) => c.includes('company') || c.includes('name') || c.includes('email') || c.includes('website'));
  const dataRows = hasHeader ? rows.slice(1) : rows;
  const col = (keywords: string[], fallbackIdx: number) => {
    if (!hasHeader) return fallbackIdx;
    const idx = firstLower.findIndex((h) => keywords.some((k) => h.includes(k)));
    return idx >= 0 ? idx : -1;
  };
  const iCompany = col(['company', 'business', 'name'], 0);
  const iWebsite = col(['website', 'url', 'site'], 1);
  const iEmail = col(['email', 'mail'], 2);
  const iPhone = col(['phone', 'mobile', 'whatsapp'], 3);
  const iContact = col(['contact', 'person'], 4);
  const iIndustry = col(['industry', 'category'], 5);
  const iLocation = col(['location', 'city', 'state'], 6);

  return dataRows
    .map((r) => ({
      companyName: iCompany >= 0 ? r[iCompany] || '' : '',
      website: iWebsite >= 0 ? r[iWebsite] || undefined : undefined,
      email: iEmail >= 0 ? r[iEmail] || undefined : undefined,
      phone: iPhone >= 0 ? r[iPhone] || undefined : undefined,
      contactName: iContact >= 0 ? r[iContact] || undefined : undefined,
      industry: iIndustry >= 0 ? r[iIndustry] || undefined : undefined,
      location: iLocation >= 0 ? r[iLocation] || undefined : undefined,
    }))
    .filter((item) => Boolean(item.companyName));
}

export default function OutreachPage() {
  const [tab, setTab] = useState<TabKey>('prospects');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [runningBatch, setRunningBatch] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [importing, setImporting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [waAccounts, setWaAccounts] = useState<WaAccount[]>([]);
  const [settings, setSettings] = useState<OutreachSettings | null>(null);
  const [prospects, setProspects] = useState<OutreachProspect[]>([]);
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Discover state
  const [discoverQuery, setDiscoverQuery] = useState('');
  const [discoverLocation, setDiscoverLocation] = useState('');
  const [discoverCount, setDiscoverCount] = useState(10);

  // Manual / CSV import state
  const [manualCompany, setManualCompany] = useState('');
  const [manualWebsite, setManualWebsite] = useState('');
  const [manualEmail, setManualEmail] = useState('');
  const [manualPhone, setManualPhone] = useState('');
  const [manualContact, setManualContact] = useState('');
  const [manualLocation, setManualLocation] = useState('');
  const [csvText, setCsvText] = useState('');

  // Setup state
  const [enabled, setEnabled] = useState(false);
  const [dailyWaLimit, setDailyWaLimit] = useState(25);
  const [dailyEmailLimit, setDailyEmailLimit] = useState(50);
  const [fromWaId, setFromWaId] = useState('default');
  const [waTemplateName, setWaTemplateName] = useState('');
  const [waTemplateLang, setWaTemplateLang] = useState('en');
  const [emailProvider, setEmailProvider] = useState<'smtp' | 'resend'>('smtp');
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState(587);
  const [smtpUser, setSmtpUser] = useState('');
  const [smtpPass, setSmtpPass] = useState('');
  const [resendApiKey, setResendApiKey] = useState('');
  const [fromEmail, setFromEmail] = useState('');
  const [fromName, setFromName] = useState('');
  const [icpDescription, setIcpDescription] = useState('');
  const [offerPitch, setOfferPitch] = useState('');

  // Draft modal state
  const [editing, setEditing] = useState<OutreachProspect | null>(null);
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');
  const [editWa, setEditWa] = useState('');

  const hydrateSettings = (s: OutreachSettings) => {
    setSettings(s);
    setEnabled(s.enabled);
    setDailyWaLimit(s.dailyWhatsappLimit);
    setDailyEmailLimit(s.dailyEmailLimit);
    setFromWaId(s.fromWhatsappConfigId ?? 'default');
    setWaTemplateName(s.whatsappTemplateName);
    setWaTemplateLang(s.whatsappTemplateLanguage);
    setEmailProvider(s.emailProvider);
    setSmtpHost(s.smtpHost);
    setSmtpPort(s.smtpPort);
    setSmtpUser(s.smtpUser);
    setFromEmail(s.fromEmail);
    setFromName(s.fromName);
    setIcpDescription(s.icpDescription);
    setOfferPitch(s.offerPitch);
  };

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [cfgRes, pRes, waRes] = await Promise.all([
        fetch('/api/outreach/config'),
        fetch(`/api/outreach/prospects?status=${encodeURIComponent(statusFilter)}&search=${encodeURIComponent(searchQuery)}`),
        fetch('/api/whatsapp/accounts'),
      ]);
      if (cfgRes.ok) {
        const j = (await cfgRes.json()) as { settings: OutreachSettings };
        hydrateSettings(j.settings);
      }
      if (pRes.ok) {
        const j = (await pRes.json()) as { prospects: OutreachProspect[] };
        setProspects(j.prospects ?? []);
      }
      if (waRes.ok) {
        const j = (await waRes.json()) as { accounts?: WaAccount[] };
        setWaAccounts(j.accounts ?? []);
      }
    } catch {
      toast.error('Failed to load outreach data.');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, searchQuery]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSaveSettings = async (overrideEnabled?: boolean) => {
    setSaving(true);
    try {
      const res = await fetch('/api/outreach/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: overrideEnabled ?? enabled,
          dailyWhatsappLimit: Number(dailyWaLimit) || 25,
          dailyEmailLimit: Number(dailyEmailLimit) || 50,
          fromWhatsappConfigId: fromWaId === 'default' ? null : fromWaId,
          whatsappTemplateName: waTemplateName,
          whatsappTemplateLanguage: waTemplateLang,
          emailProvider,
          smtpHost,
          smtpPort: Number(smtpPort) || 587,
          smtpUser,
          ...(smtpPass.trim() ? { smtpPass: smtpPass.trim() } : {}),
          ...(resendApiKey.trim() ? { resendApiKey: resendApiKey.trim() } : {}),
          fromEmail,
          fromName,
          icpDescription,
          offerPitch,
        }),
      });
      const json = (await res.json()) as { settings?: OutreachSettings; error?: string };
      if (!res.ok || !json.settings) throw new Error(json.error || 'Save failed');
      hydrateSettings(json.settings);
      setSmtpPass('');
      setResendApiKey('');
      toast.success(
        overrideEnabled !== undefined
          ? overrideEnabled
            ? 'Auto-send resumed.'
            : 'Auto-send paused.'
          : 'Outreach settings saved.'
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleRunBatch = async () => {
    setRunningBatch(true);
    try {
      const res = await fetch('/api/outreach/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxBatch: 5 }),
      });
      const json = (await res.json()) as { researched?: number; sent?: number; errors?: string[]; error?: string };
      if (!res.ok) throw new Error(json.error || 'Run failed');
      toast.success(`Researched ${json.researched ?? 0}, sent ${json.sent ?? 0}.`);
      if (json.errors && json.errors.length > 0) {
        toast.warning(json.errors[0]);
      }
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Run failed');
    } finally {
      setRunningBatch(false);
    }
  };

  const handleDiscover = async () => {
    if (!discoverQuery.trim()) {
      toast.error('Enter an industry or keyword.');
      return;
    }
    setDiscovering(true);
    try {
      const res = await fetch('/api/outreach/discover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: discoverQuery.trim(),
          location: discoverLocation.trim(),
          maxResults: discoverCount,
        }),
      });
      const json = (await res.json()) as { found?: number; added?: OutreachProspect[]; skipped?: number; error?: string };
      if (!res.ok) throw new Error(json.error || 'Discovery failed');
      toast.success(`Found ${json.found ?? 0} sites — added ${json.added?.length ?? 0}, skipped ${json.skipped ?? 0}.`);
      setTab('prospects');
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Discovery failed');
    } finally {
      setDiscovering(false);
    }
  };

  const handleAddManual = async () => {
    if (!manualCompany.trim()) {
      toast.error('Enter company name.');
      return;
    }
    setImporting(true);
    try {
      const res = await fetch('/api/outreach/prospects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: manualCompany.trim(),
          website: manualWebsite.trim() || null,
          email: manualEmail.trim() || null,
          phone: manualPhone.trim() || null,
          contactName: manualContact.trim() || null,
          location: manualLocation.trim() || null,
          source: manualWebsite.trim() ? 'url' : 'manual',
        }),
      });
      const json = (await res.json()) as { created?: OutreachProspect[]; skipped?: number; error?: string };
      if (!res.ok) throw new Error(json.error || 'Add failed');
      toast.success(json.created?.length ? 'Prospect added.' : 'Already in list (skipped).');
      setManualCompany('');
      setManualWebsite('');
      setManualEmail('');
      setManualPhone('');
      setManualContact('');
      setManualLocation('');
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Add failed');
    } finally {
      setImporting(false);
    }
  };

  const handleImportCsv = async () => {
    const items = parseCsvLines(csvText);
    if (items.length === 0) {
      toast.error('Paste at least one valid CSV row.');
      return;
    }
    setImporting(true);
    try {
      const res = await fetch('/api/outreach/prospects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prospects: items.map((i) => ({ ...i, source: 'csv' })),
        }),
      });
      const json = (await res.json()) as { created?: OutreachProspect[]; skipped?: number; error?: string };
      if (!res.ok) throw new Error(json.error || 'Import failed');
      toast.success(`Imported ${json.created?.length ?? 0}, skipped ${json.skipped ?? 0}.`);
      setCsvText('');
      setTab('prospects');
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Import failed');
    } finally {
      setImporting(false);
    }
  };

  const handleResearch = async (id: string) => {
    setBusyId(id);
    try {
      const res = await fetch(`/api/outreach/prospects/${id}/research`, { method: 'POST' });
      const json = (await res.json()) as { prospect?: OutreachProspect; error?: string };
      if (!res.ok || !json.prospect) throw new Error(json.error || 'Research failed');
      toast.success(`Drafted outreach for ${json.prospect.companyName}.`);
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Research failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleSend = async (id: string, channel: 'email' | 'whatsapp' | 'both') => {
    setBusyId(id);
    try {
      const res = await fetch(`/api/outreach/prospects/${id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel }),
      });
      const json = (await res.json()) as { sentChannels?: string[]; errors?: string[]; error?: string };
      if (!res.ok) throw new Error(json.error || 'Send failed');
      if (json.sentChannels && json.sentChannels.length > 0) {
        toast.success(`Sent via ${json.sentChannels.join(' & ')}.`);
      }
      if (json.errors && json.errors.length > 0) {
        toast.error(json.errors.join(' | '));
      }
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Send failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleStatusChange = async (id: string, status: OutreachProspect['status']) => {
    setBusyId(id);
    try {
      const res = await fetch(`/api/outreach/prospects/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw new Error('Update failed');
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Update failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (id: string) => {
    setBusyId(id);
    try {
      const res = await fetch(`/api/outreach/prospects/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Delete failed');
      toast.success('Removed prospect.');
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Delete failed');
    } finally {
      setBusyId(null);
    }
  };

  const openDraftEditor = (p: OutreachProspect) => {
    setEditing(p);
    setEditSubject(p.draftEmailSubject ?? '');
    setEditBody(p.draftEmailBody ?? '');
    setEditWa(p.draftWhatsappText ?? '');
  };

  const saveDraftEditor = async () => {
    if (!editing) return;
    setBusyId(editing.id);
    try {
      const res = await fetch(`/api/outreach/prospects/${editing.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          draftEmailSubject: editSubject,
          draftEmailBody: editBody,
          draftWhatsappText: editWa,
        }),
      });
      if (!res.ok) throw new Error('Save failed');
      toast.success('Draft saved.');
      setEditing(null);
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header matching Notifications / Reports style */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Outreach</h1>
          <p className="text-muted-foreground mt-1 text-sm">
            Discover B2B prospects, research websites with AI, and auto-send WhatsApp &amp; email within daily limits.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="bg-muted/60 flex items-center gap-3 rounded-md px-3 py-1.5 text-xs">
            <span className="inline-flex items-center gap-1 font-medium">
              <MessageSquare className="h-3.5 w-3.5 text-emerald-600" />
              WA {settings?.whatsappSentToday ?? 0}/{settings?.dailyWhatsappLimit ?? 25}
            </span>
            <span className="text-muted-foreground">·</span>
            <span className="inline-flex items-center gap-1 font-medium">
              <Mail className="h-3.5 w-3.5 text-blue-600" />
              Email {settings?.emailSentToday ?? 0}/{settings?.dailyEmailLimit ?? 50}
            </span>
          </div>

          <Button
            variant={enabled ? 'outline' : 'default'}
            size="sm"
            disabled={saving}
            onClick={() => void handleSaveSettings(!enabled)}
          >
            {enabled ? (
              <>
                <Pause className="mr-1.5 h-3.5 w-3.5" />
                Pause Auto-Send
              </>
            ) : (
              <>
                <Play className="mr-1.5 h-3.5 w-3.5" />
                Resume Auto-Send
              </>
            )}
          </Button>

          <Button variant="default" size="sm" disabled={runningBatch} onClick={() => void handleRunBatch()}>
            {runningBatch ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Sparkles className="mr-1.5 h-3.5 w-3.5" />}
            Run Batch Now
          </Button>
        </div>
      </div>

      {/* Pill filter tabs */}
      <div className="flex flex-wrap items-center gap-2">
        {(
          [
            { key: 'prospects', label: 'Prospects', icon: Compass },
            { key: 'discover', label: 'Discover & Import', icon: Search },
            { key: 'setup', label: 'Setup & Limits', icon: Send },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => setTab(item.key)}
              className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors ${
                active
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-muted text-muted-foreground hover:text-foreground'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
            </button>
          );
        })}
      </div>

      {/* TAB 1: PROSPECTS */}
      {tab === 'prospects' && (
        <div className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-1 items-center gap-2">
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Enter company, email, or phone"
                className="max-w-xs placeholder:text-muted-foreground/50"
              />
              <Select value={statusFilter} onValueChange={(v) => setStatusFilter(v || 'all')}>
                <SelectTrigger className="w-[160px]">
                  <SelectValue placeholder="Filter status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All statuses</SelectItem>
                  <SelectItem value="new">New</SelectItem>
                  <SelectItem value="researched">Researched</SelectItem>
                  <SelectItem value="drafted">Drafted</SelectItem>
                  <SelectItem value="sent">Sent</SelectItem>
                  <SelectItem value="replied">Replied</SelectItem>
                  <SelectItem value="failed">Failed</SelectItem>
                  <SelectItem value="opted_out">Opted out</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Button variant="outline" size="sm" onClick={() => void loadAll()} disabled={loading}>
              <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </Button>
          </div>

          {loading ? (
            <div className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading prospects...
            </div>
          ) : prospects.length === 0 ? (
            <Card className="border-dashed">
              <CardContent className="flex flex-col items-center justify-center py-12 text-center">
                <Compass className="text-primary mb-3 h-8 w-8" />
                <p className="font-medium">No prospects yet</p>
                <p className="text-muted-foreground mt-1 max-w-sm text-sm">
                  Use Discover &amp; Import to find target businesses or paste a CSV list, then let AI research and send outreach.
                </p>
                <Button size="sm" className="mt-4" onClick={() => setTab('discover')}>
                  <Plus className="mr-1.5 h-4 w-4" />
                  Add Prospects
                </Button>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-3">
              {prospects.map((p) => {
                const isBusy = busyId === p.id;
                return (
                  <Card key={p.id}>
                    <CardContent className="flex flex-col gap-3 p-4 lg:flex-row lg:items-start lg:justify-between">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold">{p.companyName}</span>
                          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium capitalize ${STATUS_BADGES[p.status]}`}>
                            {p.status.replace('_', ' ')}
                          </span>
                          {p.source && (
                            <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-[11px]">
                              {p.source}
                            </span>
                          )}
                        </div>
                        <div className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs">
                          {p.website && (
                            <a href={p.website} target="_blank" rel="noreferrer" className="hover:text-foreground inline-flex items-center gap-1 underline-offset-2 hover:underline">
                              <Globe className="h-3 w-3" />
                              {p.website.replace(/^https?:\/\//, '').slice(0, 38)}
                            </a>
                          )}
                          {p.email && (
                            <span className="inline-flex items-center gap-1">
                              <Mail className="h-3 w-3" />
                              {p.email}
                            </span>
                          )}
                          {p.phone && (
                            <span className="inline-flex items-center gap-1">
                              <MessageSquare className="h-3 w-3" />
                              {p.phone}
                            </span>
                          )}
                          {p.location && <span>{p.location}</span>}
                        </div>
                        {p.researchSummary && (
                          <p className="text-muted-foreground text-xs leading-relaxed">
                            {p.researchSummary}
                          </p>
                        )}
                        {p.lastError && (
                          <p className="text-xs text-red-600">{p.lastError}</p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button variant="outline" size="sm" disabled={isBusy} onClick={() => void handleResearch(p.id)}>
                          {isBusy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Sparkles className="mr-1 h-3.5 w-3.5" />}
                          Research
                        </Button>
                        <Button variant="outline" size="sm" onClick={() => openDraftEditor(p)}>
                          Drafts
                        </Button>
                        {p.email && (
                          <Button variant="outline" size="sm" disabled={isBusy || p.status === 'opted_out'} onClick={() => void handleSend(p.id, 'email')}>
                            <Mail className="mr-1 h-3.5 w-3.5" />
                            Email
                          </Button>
                        )}
                        {p.phone && (
                          <Button variant="outline" size="sm" disabled={isBusy || p.status === 'opted_out'} onClick={() => void handleSend(p.id, 'whatsapp')}>
                            <MessageSquare className="mr-1 h-3.5 w-3.5" />
                            WA
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          title="Mark Opted Out"
                          disabled={isBusy}
                          onClick={() => void handleStatusChange(p.id, 'opted_out')}
                        >
                          <Ban className="h-3.5 w-3.5 text-amber-600" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          title="Delete"
                          disabled={isBusy}
                          onClick={() => void handleDelete(p.id)}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-red-600" />
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: DISCOVER & IMPORT */}
      {tab === 'discover' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <Search className="h-4 w-4" />
                Auto-Discover Businesses
              </CardTitle>
              <CardDescription>
                Find real business websites and automatically extract contact emails &amp; phone numbers.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1.5">
                <Label>Industry / Keyword</Label>
                <Input
                  value={discoverQuery}
                  onChange={(e) => setDiscoverQuery(e.target.value)}
                  placeholder="Enter industry or keyword"
                  className="placeholder:text-muted-foreground/50"
                />
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label>City / Region</Label>
                  <Input
                    value={discoverLocation}
                    onChange={(e) => setDiscoverLocation(e.target.value)}
                    placeholder="Enter city or state"
                    className="placeholder:text-muted-foreground/50"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>Max Results</Label>
                  <Select value={String(discoverCount)} onValueChange={(v) => setDiscoverCount(Number(v) || 10)}>
                    <SelectTrigger>
                      <SelectValue placeholder="Select count" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="5">5 businesses</SelectItem>
                      <SelectItem value="10">10 businesses</SelectItem>
                      <SelectItem value="15">15 businesses</SelectItem>
                      <SelectItem value="20">20 businesses</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <Button onClick={() => void handleDiscover()} disabled={discovering} className="w-full">
                {discovering ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Search className="mr-2 h-4 w-4" />}
                Discover &amp; Scrape Sites
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <Plus className="h-4 w-4" />
                Add Single Company / Website
              </CardTitle>
              <CardDescription>
                Add a business URL or contact details directly — AI will scrape the site during research.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label>Company Name</Label>
                  <Input value={manualCompany} onChange={(e) => setManualCompany(e.target.value)} placeholder="Enter company name" className="placeholder:text-muted-foreground/50" />
                </div>
                <div className="space-y-1.5">
                  <Label>Website URL</Label>
                  <Input value={manualWebsite} onChange={(e) => setManualWebsite(e.target.value)} placeholder="Enter website URL" className="placeholder:text-muted-foreground/50" />
                </div>
                <div className="space-y-1.5">
                  <Label>Email</Label>
                  <Input value={manualEmail} onChange={(e) => setManualEmail(e.target.value)} placeholder="Enter email" className="placeholder:text-muted-foreground/50" />
                </div>
                <div className="space-y-1.5">
                  <Label>WhatsApp / Phone</Label>
                  <Input value={manualPhone} onChange={(e) => setManualPhone(e.target.value)} placeholder="Enter phone number" className="placeholder:text-muted-foreground/50" />
                </div>
                <div className="space-y-1.5">
                  <Label>Contact Person</Label>
                  <Input value={manualContact} onChange={(e) => setManualContact(e.target.value)} placeholder="Enter contact name" className="placeholder:text-muted-foreground/50" />
                </div>
                <div className="space-y-1.5">
                  <Label>Location</Label>
                  <Input value={manualLocation} onChange={(e) => setManualLocation(e.target.value)} placeholder="Enter city" className="placeholder:text-muted-foreground/50" />
                </div>
              </div>
              <Button variant="outline" onClick={() => void handleAddManual()} disabled={importing} className="w-full">
                <Plus className="mr-2 h-4 w-4" />
                Add Prospect
              </Button>
            </CardContent>
          </Card>

          <Card className="lg:col-span-2">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <Upload className="h-4 w-4" />
                Bulk CSV Import
              </CardTitle>
              <CardDescription>
                Paste CSV rows with columns: company, website, email, phone, contact, industry, location
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <Textarea
                rows={5}
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
                placeholder="Enter CSV rows"
                className="font-mono text-xs placeholder:text-muted-foreground/50"
              />
              <Button variant="outline" onClick={() => void handleImportCsv()} disabled={importing || !csvText.trim()}>
                <Upload className="mr-2 h-4 w-4" />
                Import CSV Rows
              </Button>
            </CardContent>
          </Card>
        </div>
      )}

      {/* TAB 3: SETUP & LIMITS */}
      {tab === 'setup' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">ICP, Pitch &amp; Safety Limits</CardTitle>
              <CardDescription>
                Controls who AI writes for, daily auto-send caps, and the global pause switch.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex items-center justify-between rounded-md border p-3">
                <div>
                  <p className="text-sm font-medium">Enable Full Auto-Send</p>
                  <p className="text-muted-foreground text-xs">
                    Automatically research &amp; send within daily limits when cron runs.
                  </p>
                </div>
                <Switch checked={enabled} onCheckedChange={setEnabled} />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label>Daily WhatsApp Limit</Label>
                  <Input type="number" min={1} max={500} value={dailyWaLimit} onChange={(e) => setDailyWaLimit(Number(e.target.value))} />
                </div>
                <div className="space-y-1.5">
                  <Label>Daily Email Limit</Label>
                  <Input type="number" min={1} max={1000} value={dailyEmailLimit} onChange={(e) => setDailyEmailLimit(Number(e.target.value))} />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label>Ideal Customer Profile (ICP)</Label>
                <Textarea rows={3} value={icpDescription} onChange={(e) => setIcpDescription(e.target.value)} placeholder="Enter target customers" className="placeholder:text-muted-foreground/50" />
              </div>

              <div className="space-y-1.5">
                <Label>Offer / Pitch</Label>
                <Textarea rows={3} value={offerPitch} onChange={(e) => setOfferPitch(e.target.value)} placeholder="Enter your offer" className="placeholder:text-muted-foreground/50" />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Channels (WhatsApp + Cold Email)</CardTitle>
              <CardDescription>
                Use a Meta-approved WhatsApp template for cold messages plus SMTP or Resend for email.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1.5">
                <Label>Send From WhatsApp Number</Label>
                <Select value={fromWaId} onValueChange={(v) => setFromWaId(v || 'default')}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select number" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="default">Default Workspace Number</SelectItem>
                    {waAccounts.map((wa) => (
                      <SelectItem key={wa.id} value={wa.id}>
                        {wa.label || 'WhatsApp'} ({wa.display_phone_number || 'Unverified'})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label>Meta Template Name</Label>
                  <Input value={waTemplateName} onChange={(e) => setWaTemplateName(e.target.value)} placeholder="Enter template name" className="placeholder:text-muted-foreground/50" />
                </div>
                <div className="space-y-1.5">
                  <Label>Template Language</Label>
                  <Input value={waTemplateLang} onChange={(e) => setWaTemplateLang(e.target.value)} placeholder="Enter code" className="placeholder:text-muted-foreground/50" />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label>Email Provider</Label>
                <Select value={emailProvider} onValueChange={(v) => setEmailProvider(v === 'resend' ? 'resend' : 'smtp')}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select provider" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="smtp">SMTP (Gmail / Hostinger / Zoho)</SelectItem>
                    <SelectItem value="resend">Resend API</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label>From Name</Label>
                  <Input value={fromName} onChange={(e) => setFromName(e.target.value)} placeholder="Enter sender name" className="placeholder:text-muted-foreground/50" />
                </div>
                <div className="space-y-1.5">
                  <Label>From Email</Label>
                  <Input value={fromEmail} onChange={(e) => setFromEmail(e.target.value)} placeholder="Enter sender email" className="placeholder:text-muted-foreground/50" />
                </div>
              </div>

              {emailProvider === 'smtp' ? (
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label>SMTP Host</Label>
                    <Input value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} placeholder="Enter SMTP host" className="placeholder:text-muted-foreground/50" />
                  </div>
                  <div className="space-y-1.5">
                    <Label>SMTP Port</Label>
                    <Input type="number" value={smtpPort} onChange={(e) => setSmtpPort(Number(e.target.value))} />
                  </div>
                  <div className="space-y-1.5">
                    <Label>SMTP Username</Label>
                    <Input value={smtpUser} onChange={(e) => setSmtpUser(e.target.value)} placeholder="Enter username" className="placeholder:text-muted-foreground/50" />
                  </div>
                  <div className="space-y-1.5">
                    <Label>SMTP Password {settings?.hasSmtpPass ? '(Saved)' : ''}</Label>
                    <Input type="password" value={smtpPass} onChange={(e) => setSmtpPass(e.target.value)} placeholder="Enter password" className="placeholder:text-muted-foreground/50" />
                  </div>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <Label>Resend API Key {settings?.hasResendKey ? '(Saved)' : ''}</Label>
                  <Input type="password" value={resendApiKey} onChange={(e) => setResendApiKey(e.target.value)} placeholder="Enter API key" className="placeholder:text-muted-foreground/50" />
                </div>
              )}

              <Button onClick={() => void handleSaveSettings()} disabled={saving} className="w-full">
                {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                Save Setup &amp; Limits
              </Button>

              {settings?.lastStatus && (
                <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                  Last run: {settings.lastStatus}
                  {settings.lastError ? ` — ${settings.lastError}` : ''}
                </p>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {/* Draft editor dialog */}
      <Dialog open={Boolean(editing)} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{editing?.companyName}</DialogTitle>
            <DialogDescription>
              {editing?.buyingSignals || 'Review or edit the personalized email and WhatsApp drafts.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label>Email Subject</Label>
              <Input value={editSubject} onChange={(e) => setEditSubject(e.target.value)} placeholder="Enter subject" className="placeholder:text-muted-foreground/50" />
            </div>
            <div className="space-y-1.5">
              <Label>Email Body</Label>
              <Textarea rows={5} value={editBody} onChange={(e) => setEditBody(e.target.value)} placeholder="Enter email body" className="placeholder:text-muted-foreground/50" />
            </div>
            <div className="space-y-1.5">
              <Label>WhatsApp Intro Message</Label>
              <Textarea rows={3} value={editWa} onChange={(e) => setEditWa(e.target.value)} placeholder="Enter WhatsApp message" className="placeholder:text-muted-foreground/50" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>Cancel</Button>
            <Button onClick={() => void saveDraftEditor()} disabled={Boolean(editing && busyId === editing.id)}>
              Save Draft
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
