'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  Activity,
  Bot,
  Clock,
  Loader2,
  PlayCircle,
  ShieldCheck,
  UserCheck,
  Users,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

interface MonitoringPayload {
  employees: Array<{
    id: string;
    full_name: string;
    role: string;
    access_mode: string;
    has_login: boolean;
    assigned_whatsapp_config_ids: string[];
    ai_summary: {
      human_active_conversations: number;
      ai_active_conversations: number;
      draft_only_conversations: number;
    };
  }>;
  whatsapp_accounts: Array<{
    id: string;
    display_name: string | null;
    display_phone_number: string | null;
    ai_control_mode: string;
    human_active_count: number;
    ai_active_count: number;
    draft_only_count: number;
  }>;
  active_human_conversations: Array<{
    id: string;
    contact_name: string | null;
    contact_phone: string | null;
    whatsapp_name: string | null;
    takeover_source: string | null;
    human_takeover_at: string | null;
    ai_resume_at: string | null;
    manual_pause: boolean;
    escalation_locked: boolean;
    last_message_text: string | null;
  }>;
  ai_handled_conversations: Array<{
    id: string;
    contact_name: string | null;
    whatsapp_name: string | null;
    ai_reply_count: number;
    ai_control_mode: string;
  }>;
  takeover_history: Array<{
    id: string;
    contact_name: string | null;
    event_type: string;
    source: string;
    actor_name: string | null;
    resume_at: string | null;
    created_at: string;
  }>;
  assigned_leads: Array<{
    id: string;
    customer_name: string | null;
    customer_phone: string | null;
    crm_lead_id: string | null;
    sync_status: string;
  }>;
  pending_enquiries: Array<{
    conversation_id: string;
    customer_name: string | null;
    customer_phone: string | null;
    enquiry_summary: string | null;
  }>;
}

export default function MonitoringPage() {
  const [data, setData] = useState<MonitoringPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/monitoring/overview', { cache: 'no-store' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json.error || 'Unable to load monitoring overview');
        return;
      }
      setError(null);
      setData(json);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const resumeConversation = async (conversationId: string) => {
    const res = await fetch(`/api/ai/autoreply/${conversationId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resume' }),
    });
    if (!res.ok) {
      toast.error('Failed to resume AI');
      return;
    }
    toast.success('AI resumed for conversation');
    await loadOverview();
  };

  if (loading) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <Card className="mx-auto max-w-xl">
        <CardContent className="py-10 text-center text-sm text-rose-600">
          {error || 'Access restricted'}
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            <Activity className="text-primary h-6 w-6" />
            Owner Monitoring & Human Takeover
          </h1>
          <p className="text-muted-foreground text-sm">
            Live visibility across employee access modes, assigned WhatsApp accounts, human takeovers, and auto-resume timers.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={loadOverview}>
          Refresh
        </Button>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card>
          <CardContent className="pt-5">
            <div className="text-muted-foreground flex items-center gap-2 text-xs">
              <Users className="h-4 w-4" /> Employees
            </div>
            <p className="mt-1 text-2xl font-semibold">{data.employees.length}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-5">
            <div className="text-muted-foreground flex items-center gap-2 text-xs">
              <UserCheck className="h-4 w-4 text-amber-500" /> Human Active
            </div>
            <p className="mt-1 text-2xl font-semibold">
              {data.active_human_conversations.length}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-5">
            <div className="text-muted-foreground flex items-center gap-2 text-xs">
              <Bot className="h-4 w-4 text-emerald-500" /> AI Handled
            </div>
            <p className="mt-1 text-2xl font-semibold">
              {data.ai_handled_conversations.length}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-5">
            <div className="text-muted-foreground flex items-center gap-2 text-xs">
              <Clock className="h-4 w-4 text-sky-500" /> Pending Enquiries
            </div>
            <p className="mt-1 text-2xl font-semibold">
              {data.pending_enquiries.length}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Employee Access Modes & AI Status */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <ShieldCheck className="h-4 w-4" />
            Employee Access Modes & AI Status
          </CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-muted-foreground border-b text-xs uppercase">
              <tr>
                <th className="py-2 pr-4">Employee</th>
                <th className="py-2 pr-4">Role</th>
                <th className="py-2 pr-4">Access Mode</th>
                <th className="py-2 pr-4">Numbers</th>
                <th className="py-2">AI / Human / Draft</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {data.employees.map((emp) => (
                <tr key={emp.id}>
                  <td className="py-2.5 pr-4 font-medium">{emp.full_name}</td>
                  <td className="py-2.5 pr-4 capitalize">{emp.role}</td>
                  <td className="py-2.5 pr-4">
                    <Badge variant="outline">
                      {emp.access_mode.replace('_', ' ')}
                    </Badge>
                  </td>
                  <td className="py-2.5 pr-4">
                    {emp.assigned_whatsapp_config_ids.length} assigned
                  </td>
                  <td className="py-2.5 text-xs">
                    {emp.ai_summary.ai_active_conversations} AI ·{' '}
                    {emp.ai_summary.human_active_conversations} Human ·{' '}
                    {emp.ai_summary.draft_only_conversations} Draft
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>

      {/* Active Human Takeovers & Automatic Resume */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              Active Human Conversations ({data.active_human_conversations.length})
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {data.active_human_conversations.length === 0 ? (
              <p className="text-muted-foreground text-sm">No active human takeovers.</p>
            ) : (
              data.active_human_conversations.map((conv) => (
                <div
                  key={conv.id}
                  className="flex flex-col gap-2 rounded-lg border p-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">
                        {conv.contact_name || conv.contact_phone || 'Customer'}
                      </span>
                      <Badge variant="secondary">
                        {(conv.takeover_source || 'manual').replace(/_/g, ' ')}
                      </Badge>
                    </div>
                    <p className="text-muted-foreground text-xs">
                      {conv.manual_pause
                        ? 'Manual pause (auto-resume blocked)'
                        : conv.escalation_locked
                          ? 'Escalation locked'
                          : conv.ai_resume_at
                            ? `Auto-resume: ${new Date(conv.ai_resume_at).toLocaleString()}`
                            : 'Manual resume only'}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => resumeConversation(conv.id)}
                  >
                    <PlayCircle className="mr-1.5 h-3.5 w-3.5" />
                    Resume AI
                  </Button>
                </div>
              ))
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Human Takeover History</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {data.takeover_history.length === 0 ? (
              <p className="text-muted-foreground text-sm">No takeover events recorded yet.</p>
            ) : (
              data.takeover_history.slice(0, 12).map((evt) => (
                <div
                  key={evt.id}
                  className="flex items-center justify-between border-b pb-2 text-xs last:border-0"
                >
                  <div>
                    <span className="font-medium">
                      {evt.contact_name || 'Conversation'}
                    </span>{' '}
                    · {evt.event_type.replace(/_/g, ' ')} ({evt.source.replace(/_/g, ' ')})
                    {evt.actor_name ? ` by ${evt.actor_name}` : ''}
                  </div>
                  <span className="text-muted-foreground shrink-0">
                    {new Date(evt.created_at).toLocaleTimeString()}
                  </span>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
