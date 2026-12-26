'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  Copy,
  Globe,
  Loader2,
  MessageCircle,
  Plus,
  Trash2,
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

interface MetaConnection {
  id: string;
  channel: 'instagram' | 'facebook';
  pageId: string;
  igBusinessId: string | null;
  displayName: string;
  verifyToken: string;
  autoReplyEnabled: boolean;
  commentDmEnabled: boolean;
  commentDmKeyword: string;
  commentDmReply: string;
  leadAdsEnabled: boolean;
  isActive: boolean;
  lastEventAt: string | null;
  lastError: string | null;
}

interface MetaLead {
  id: string;
  leadgenId: string;
  fullName: string | null;
  email: string | null;
  phone: string | null;
  dealId: string | null;
  status: string;
  error: string | null;
  createdAt: string;
}

export function MetaChannelsSettings() {
  const [connections, setConnections] = useState<MetaConnection[]>([]);
  const [leads, setLeads] = useState<MetaLead[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [channel, setChannel] = useState<'instagram' | 'facebook'>('instagram');
  const [displayName, setDisplayName] = useState('');
  const [pageId, setPageId] = useState('');
  const [igBusinessId, setIgBusinessId] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [autoReplyEnabled, setAutoReplyEnabled] = useState(true);
  const [commentDmEnabled, setCommentDmEnabled] = useState(false);
  const [commentDmKeyword, setCommentDmKeyword] = useState('');
  const [commentDmReply, setCommentDmReply] = useState('');
  const [leadAdsEnabled, setLeadAdsEnabled] = useState(true);

  const webhookUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/api/meta-channels/webhook`
      : 'https://calls.businz.com/api/meta-channels/webhook';

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [cRes, lRes] = await Promise.all([
        fetch('/api/meta-channels/connections'),
        fetch('/api/meta-channels/leads'),
      ]);
      if (cRes.ok) {
        const j = (await cRes.json()) as { connections?: MetaConnection[] };
        setConnections(j.connections ?? []);
      }
      if (lRes.ok) {
        const j = (await lRes.json()) as { leads?: MetaLead[] };
        setLeads(j.leads ?? []);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleCopy = (text: string, label: string) => {
    void navigator.clipboard.writeText(text);
    toast.success(`Copied ${label}.`);
  };

  const handleCreate = async () => {
    if (!pageId.trim() || !accessToken.trim()) {
      toast.error('Enter Page ID and Page Access Token.');
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/meta-channels/connections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel,
          displayName: displayName.trim() || `${channel === 'instagram' ? 'Instagram' : 'Facebook'} Page`,
          pageId: pageId.trim(),
          igBusinessId: igBusinessId.trim() || null,
          accessToken: accessToken.trim(),
          autoReplyEnabled,
          commentDmEnabled,
          commentDmKeyword: commentDmKeyword.trim(),
          commentDmReply: commentDmReply.trim(),
          leadAdsEnabled,
        }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to connect');
      toast.success('Connected Meta channel.');
      setDisplayName('');
      setPageId('');
      setIgBusinessId('');
      setAccessToken('');
      setCommentDmKeyword('');
      setCommentDmReply('');
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to connect');
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (conn: MetaConnection, patch: Partial<MetaConnection>) => {
    const res = await fetch(`/api/meta-channels/connections/${conn.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      toast.error('Failed to update connection');
      return;
    }
    await loadAll();
  };

  const handleDelete = async (id: string) => {
    const res = await fetch(`/api/meta-channels/connections/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      toast.error('Failed to delete connection');
      return;
    }
    toast.success('Removed connection.');
    await loadAll();
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold tracking-tight">Meta</h2>
        <p className="text-muted-foreground mt-1 text-sm">
          Connect your Meta account (Facebook Page + linked Instagram Business together), or add Instagram and Facebook separately.
        </p>
      </div>

      {/* Webhook Callback Card */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Meta Webhook URL</CardTitle>
          <CardDescription>
            Paste this callback URL in Meta App Dashboard → Webhooks (subscribe to messages, comments, feed, and leadgen).
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input readOnly value={webhookUrl} className="font-mono text-xs" />
          <Button variant="outline" size="sm" onClick={() => handleCopy(webhookUrl, 'Webhook URL')}>
            <Copy className="mr-1.5 h-3.5 w-3.5" />
            Copy URL
          </Button>
        </CardContent>
      </Card>

      {/* Connect Form */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Connect Meta Account (or Separate Page / IG)</CardTitle>
          <CardDescription>
            If Instagram is linked to your Facebook Page, enter both IDs with one Page Access Token. Otherwise add Instagram or Facebook separately.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Channel</Label>
              <Select value={channel} onValueChange={(v) => setChannel(v === 'facebook' ? 'facebook' : 'instagram')}>
                <SelectTrigger>
                  <SelectValue placeholder="Select channel" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="instagram">Meta / Instagram (linked IG + FB Page)</SelectItem>
                  <SelectItem value="facebook">Facebook Page only (Messenger + Lead Ads)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Display Name</Label>
              <Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Enter page name" className="placeholder:text-muted-foreground/50" />
            </div>
            <div className="space-y-1.5">
              <Label>Facebook Page ID</Label>
              <Input value={pageId} onChange={(e) => setPageId(e.target.value)} placeholder="Enter Page ID" className="placeholder:text-muted-foreground/50" />
            </div>
            <div className="space-y-1.5">
              <Label>Instagram Business ID (optional)</Label>
              <Input value={igBusinessId} onChange={(e) => setIgBusinessId(e.target.value)} placeholder="Enter IG ID" className="placeholder:text-muted-foreground/50" />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>Page Access Token</Label>
            <Input type="password" value={accessToken} onChange={(e) => setAccessToken(e.target.value)} placeholder="Enter access token" className="placeholder:text-muted-foreground/50" />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="flex items-center justify-between rounded-md border p-3">
              <span className="text-xs font-medium">AI Auto-Reply DMs</span>
              <Switch checked={autoReplyEnabled} onCheckedChange={setAutoReplyEnabled} />
            </div>
            <div className="flex items-center justify-between rounded-md border p-3">
              <span className="text-xs font-medium">Comment → 1 Private DM</span>
              <Switch checked={commentDmEnabled} onCheckedChange={setCommentDmEnabled} />
            </div>
            <div className="flex items-center justify-between rounded-md border p-3">
              <span className="text-xs font-medium">Lead Ads → Pipeline</span>
              <Switch checked={leadAdsEnabled} onCheckedChange={setLeadAdsEnabled} />
            </div>
          </div>

          {commentDmEnabled && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Comment Keyword(s) (optional)</Label>
                <Input value={commentDmKeyword} onChange={(e) => setCommentDmKeyword(e.target.value)} placeholder="Enter keywords" className="placeholder:text-muted-foreground/50" />
              </div>
              <div className="space-y-1.5">
                <Label>Private DM Reply</Label>
                <Textarea rows={2} value={commentDmReply} onChange={(e) => setCommentDmReply(e.target.value)} placeholder="Enter DM reply" className="placeholder:text-muted-foreground/50" />
              </div>
            </div>
          )}

          <Button onClick={() => void handleCreate()} disabled={saving}>
            {saving ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Plus className="mr-1.5 h-4 w-4" />}
            Connect Channel
          </Button>
        </CardContent>
      </Card>

      {/* Connected Accounts */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Connected Accounts</CardTitle>
        </CardHeader>
        <CardContent>
          {loading ? (
            <p className="text-muted-foreground flex items-center gap-2 text-xs">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Loading connections...
            </p>
          ) : connections.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No Instagram or Facebook pages connected yet.
            </p>
          ) : (
            <div className="space-y-3">
              {connections.map((c) => (
                <div key={c.id} className="flex flex-col gap-3 rounded-lg border p-3.5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {c.channel === 'instagram' ? (
                        <MessageCircle className="h-4 w-4 text-pink-600" />
                      ) : (
                        <Globe className="h-4 w-4 text-blue-600" />
                      )}
                      <span className="font-medium">{c.displayName}</span>
                      <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-[11px]">
                        Page {c.pageId}
                      </span>
                    </div>
                    <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
                      <span>Verify token: <code className="font-mono">{c.verifyToken}</code></span>
                      <button type="button" onClick={() => handleCopy(c.verifyToken, 'Verify Token')} className="hover:text-foreground underline">
                        Copy
                      </button>
                    </div>
                    {c.lastError && <p className="text-xs text-red-600">{c.lastError}</p>}
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch checked={c.isActive} onCheckedChange={(val) => void handleToggle(c, { isActive: val })} />
                    <Button variant="ghost" size="sm" onClick={() => void handleDelete(c.id)}>
                      <Trash2 className="h-3.5 w-3.5 text-red-600" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Recent Meta Lead Ads */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Recent Meta Lead Ads</CardTitle>
          <CardDescription>
            Automatically creates a Contact + Deal inside your first Pipeline whenever someone submits a Lead Ad form.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {leads.length === 0 ? (
            <p className="text-muted-foreground text-sm">No Meta Lead Ads received yet.</p>
          ) : (
            <div className="space-y-2">
              {leads.map((l) => (
                <div key={l.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs">
                  <div>
                    <span className="font-medium">{l.fullName || l.leadgenId}</span>
                    {l.phone && <span className="text-muted-foreground ml-2">{l.phone}</span>}
                    {l.email && <span className="text-muted-foreground ml-2">{l.email}</span>}
                  </div>
                  <span className={l.status === 'created' ? 'text-emerald-700 font-medium' : 'text-red-600'}>
                    {l.status === 'created' ? 'Added to Pipeline' : l.error || l.status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
