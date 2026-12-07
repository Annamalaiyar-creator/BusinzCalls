'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  Bot,
  Loader2,
  PauseCircle,
  PlayCircle,
  Send,
  Sparkles,
  UserCheck,
  PowerOff,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { useAccess } from '@/hooks/use-access';

interface AssignedConnection {
  id: string;
  display_name: string | null;
  display_phone_number: string | null;
  ai_control_mode?: 'ai_active' | 'draft_only' | 'ai_disabled' | null;
}

interface InboxConversation {
  id: string;
  contact_name: string | null;
  contact_phone: string | null;
  last_message_text: string | null;
  ai_autoreply_disabled?: boolean;
  human_takeover_active?: boolean;
  ai_control_mode?: string | null;
  ai_resume_at?: string | null;
}

const STATE_BADGE: Record<string, { label: string; className: string }> = {
  ai_active: {
    label: 'AI Active',
    className: 'bg-emerald-500/15 text-emerald-700 border-emerald-500/30',
  },
  human_active: {
    label: 'Human Active',
    className: 'bg-amber-500/15 text-amber-700 border-amber-500/30',
  },
  draft_only: {
    label: 'Draft Only',
    className: 'bg-sky-500/15 text-sky-700 border-sky-500/30',
  },
  ai_disabled: {
    label: 'AI Disabled',
    className: 'bg-rose-500/15 text-rose-700 border-rose-500/30',
  },
};

export default function MyAiPage() {
  const access = useAccess();
  const [connections, setConnections] = useState<AssignedConnection[]>([]);
  const [conversations, setConversations] = useState<InboxConversation[]>([]);
  const [loading, setLoading] = useState(true);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [connRes, convRes] = await Promise.all([
        fetch('/api/whatsapp/accounts', { cache: 'no-store' }),
        fetch('/api/inbox/conversations?limit=25', { cache: 'no-store' }),
      ]);
      const connData = connRes.ok ? await connRes.json() : { accounts: [] };
      const convData = convRes.ok ? await convRes.json() : { conversations: [] };
      setConnections(Array.isArray(connData.accounts) ? connData.accounts : []);
      setConversations(Array.isArray(convData.conversations) ? convData.conversations : []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const setNumberMode = async (
    id: string,
    mode: 'ai_active' | 'draft_only' | 'ai_disabled'
  ) => {
    setBusyId(id);
    try {
      const res = await fetch(`/api/whatsapp/accounts/${id}/ai-control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ai_control_mode: mode }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Failed to update number AI mode');
        return;
      }
      toast.success(`Updated number AI state to ${STATE_BADGE[mode].label}`);
      await loadData();
    } finally {
      setBusyId(null);
    }
  };

  const controlConversation = async (
    conversationId: string,
    action: 'takeover' | 'pause' | 'resume' | 'draft_only' | 'disable_ai'
  ) => {
    setBusyId(conversationId);
    try {
      const res = await fetch(`/api/ai/autoreply/${conversationId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          assign_to_me: action === 'takeover',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Failed to update conversation AI');
        return;
      }
      toast.success('Conversation AI state updated');
      await loadData();
    } finally {
      setBusyId(null);
    }
  };

  const generateDraft = async (conversationId: string) => {
    setBusyId(`draft:${conversationId}`);
    try {
      const res = await fetch('/api/ai/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Could not generate AI draft');
        return;
      }
      setDrafts((prev) => ({ ...prev, [conversationId]: data.draft || '' }));
    } finally {
      setBusyId(null);
    }
  };

  const sendDraft = async (conversationId: string) => {
    const text = (drafts[conversationId] ?? '').trim();
    if (!text) return;
    setBusyId(`send:${conversationId}`);
    try {
      const res = await fetch('/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId, text }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Failed to send reply');
        return;
      }
      toast.success('Reply sent to customer');
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[conversationId];
        return next;
      });
      await loadData();
    } finally {
      setBusyId(null);
    }
  };

  const canControlNumber = Boolean(access.permissions['ai.control_assigned_number']);
  const canTakeover = Boolean(access.permissions['inbox.takeover']);
  const canEditSendDrafts = Boolean(access.permissions['ai.edit_send_drafts']);

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
          <Bot className="text-primary h-6 w-6" />
          My AI Controls
        </h1>
        <p className="text-muted-foreground text-sm">
          Manage AI takeover, drafts, and assigned WhatsApp number automation states.
        </p>
      </div>

      {/* Assigned WhatsApp Account AI Controls */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Assigned WhatsApp Numbers</CardTitle>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="flex justify-center py-6">
              <Loader2 className="text-muted-foreground h-5 w-5 animate-spin" />
            </div>
          ) : connections.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No WhatsApp numbers assigned to your account.
            </p>
          ) : (
            <div className="space-y-3">
              {connections.map((conn) => {
                const mode = conn.ai_control_mode ?? 'ai_active';
                const badge = STATE_BADGE[mode] ?? STATE_BADGE.ai_active;
                return (
                  <div
                    key={conn.id}
                    className="flex flex-col gap-3 rounded-lg border p-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-medium">
                          {conn.display_name || conn.display_phone_number || 'WhatsApp Number'}
                        </span>
                        <Badge variant="outline" className={badge.className}>
                          {badge.label}
                        </Badge>
                      </div>
                      {conn.display_phone_number && (
                        <p className="text-muted-foreground text-xs">
                          {conn.display_phone_number}
                        </p>
                      )}
                    </div>
                    {canControlNumber && (
                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          variant={mode === 'ai_active' ? 'default' : 'outline'}
                          disabled={busyId === conn.id}
                          onClick={() => setNumberMode(conn.id, 'ai_active')}
                        >
                          AI Active
                        </Button>
                        <Button
                          size="sm"
                          variant={mode === 'draft_only' ? 'default' : 'outline'}
                          disabled={busyId === conn.id}
                          onClick={() => setNumberMode(conn.id, 'draft_only')}
                        >
                          Draft Only
                        </Button>
                        <Button
                          size="sm"
                          variant={mode === 'ai_disabled' ? 'destructive' : 'outline'}
                          disabled={busyId === conn.id}
                          onClick={() => setNumberMode(conn.id, 'ai_disabled')}
                        >
                          Disable AI
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Conversation Controls & AI Drafts */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Conversation Takeover & AI Drafts</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {conversations.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No active conversations on your assigned WhatsApp accounts.
            </p>
          ) : (
            conversations.map((conv) => {
              const stateKey =
                conv.ai_control_mode === 'ai_disabled'
                  ? 'ai_disabled'
                  : conv.human_takeover_active || conv.ai_autoreply_disabled
                    ? 'human_active'
                    : conv.ai_control_mode === 'draft_only'
                      ? 'draft_only'
                      : 'ai_active';
              const badge = STATE_BADGE[stateKey];
              const draftText = drafts[conv.id];

              return (
                <div key={conv.id} className="space-y-3 rounded-lg border p-4">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">
                          {conv.contact_name || conv.contact_phone || 'Customer'}
                        </span>
                        <Badge variant="outline" className={badge.className}>
                          {badge.label}
                        </Badge>
                      </div>
                      {conv.last_message_text && (
                        <p className="text-muted-foreground mt-0.5 line-clamp-1 text-xs">
                          {conv.last_message_text}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {canTakeover && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busyId === conv.id}
                            onClick={() => controlConversation(conv.id, 'takeover')}
                          >
                            <UserCheck className="mr-1 h-3.5 w-3.5" />
                            Take Over
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busyId === conv.id}
                            onClick={() => controlConversation(conv.id, 'pause')}
                          >
                            <PauseCircle className="mr-1 h-3.5 w-3.5" />
                            Pause AI
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busyId === conv.id}
                            onClick={() => controlConversation(conv.id, 'resume')}
                          >
                            <PlayCircle className="mr-1 h-3.5 w-3.5" />
                            Resume AI
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busyId === conv.id}
                            onClick={() => controlConversation(conv.id, 'disable_ai')}
                          >
                            <PowerOff className="mr-1 h-3.5 w-3.5" />
                            Disable
                          </Button>
                        </>
                      )}
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busyId === `draft:${conv.id}`}
                        onClick={() => generateDraft(conv.id)}
                      >
                        <Sparkles className="mr-1 h-3.5 w-3.5" />
                        AI Draft
                      </Button>
                    </div>
                  </div>

                  {typeof draftText === 'string' && (
                    <div className="bg-muted/40 space-y-2 rounded-md border p-3">
                      <Textarea
                        rows={3}
                        value={draftText}
                        onChange={(e) =>
                          setDrafts((prev) => ({ ...prev, [conv.id]: e.target.value }))
                        }
                        readOnly={!canEditSendDrafts}
                      />
                      {canEditSendDrafts && (
                        <div className="flex justify-end">
                          <Button
                            size="sm"
                            disabled={busyId === `send:${conv.id}` || !draftText.trim()}
                            onClick={() => sendDraft(conv.id)}
                          >
                            <Send className="mr-1.5 h-3.5 w-3.5" />
                            Send Suggested Reply
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </CardContent>
      </Card>
    </div>
  );
}
