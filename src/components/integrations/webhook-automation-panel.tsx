'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Loader2, Play, Plus, RefreshCw } from 'lucide-react';
import type {
  IntegrationAutomationRule,
  IntegrationAutomationRun,
} from '@/lib/integrations/automation-rules';

interface IntegrationOption {
  id: string;
  name: string;
}

export function WebhookAutomationPanel({
  integrations,
}: {
  integrations: IntegrationOption[];
}) {
  const [loading, setLoading] = useState(true);
  const [rules, setRules] = useState<IntegrationAutomationRule[]>([]);
  const [runs, setRuns] = useState<IntegrationAutomationRun[]>([]);
  const [creating, setCreating] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all');
  const [eventFilter, setEventFilter] = useState('all');

  const [name, setName] = useState('');
  const [triggerEvent, setTriggerEvent] = useState('quotation.approved');
  const [integrationId, setIntegrationId] = useState('');
  const [documentType, setDocumentType] = useState('quotation_pdf');
  const [messageTemplate, setMessageTemplate] = useState(
    'Hello {{customerName}}, your approved quotation {{reference}} is ready.'
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/integrations/automation-rules');
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        setRules(Array.isArray(json.rules) ? json.rules : []);
        setRuns(Array.isArray(json.runs) ? json.runs : []);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async () => {
    if (!name.trim()) {
      toast.error('Rule name is required');
      return;
    }
    setCreating(true);
    try {
      const res = await fetch('/api/integrations/automation-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          triggerEvent,
          integrationId: integrationId || null,
          documentType: documentType || null,
          messageTemplate,
          requireApproval: true,
          isEnabled: false,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Failed to create rule');
        return;
      }
      setName('');
      toast.success('Automation rule created (disabled by default)');
      await load();
    } finally {
      setCreating(false);
    }
  };

  const toggleRule = async (rule: IntegrationAutomationRule) => {
    const res = await fetch('/api/integrations/automation-rules', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: rule.id, isEnabled: !rule.isEnabled }),
    });
    if (res.ok) {
      await load();
      toast.success(`Rule ${!rule.isEnabled ? 'enabled' : 'disabled'}`);
    }
  };

  const replayRun = async (runId: string) => {
    const res = await fetch('/api/integrations/automation-rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'replay_run', runId }),
    });
    if (res.ok) {
      toast.success('Automation run queued for replay');
      await load();
    }
  };

  return (
    <div className="space-y-4">
      <div className="border-border bg-card space-y-3 rounded-xl border p-5">
        <h3 className="text-sm font-semibold">Universal Webhook Automation Rules</h3>
        <div className="grid gap-2.5 sm:grid-cols-2">
          <input
            type="text"
            placeholder="Rule name (e.g. Send Approved Quotation PDF)"
            className="border-border bg-background rounded-md border px-2.5 py-1.5 text-xs"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <select
            className="border-border bg-background rounded-md border px-2.5 py-1.5 text-xs"
            value={triggerEvent}
            onChange={(e) => setTriggerEvent(e.target.value)}
          >
            <option value="quotation.approved">quotation.approved</option>
            <option value="quotation.created">quotation.created</option>
            <option value="quotation.revised">quotation.revised</option>
            <option value="lead.created">lead.created</option>
            <option value="lead.assigned">lead.assigned</option>
            <option value="invoice.approved">invoice.approved</option>
            <option value="dispatch.updated">dispatch.updated</option>
          </select>
          <select
            className="border-border bg-background rounded-md border px-2.5 py-1.5 text-xs"
            value={integrationId}
            onChange={(e) => setIntegrationId(e.target.value)}
          >
            <option value="">Any connected CRM/ERP</option>
            {integrations.map((int) => (
              <option key={int.id} value={int.id}>
                {int.name}
              </option>
            ))}
          </select>
          <select
            className="border-border bg-background rounded-md border px-2.5 py-1.5 text-xs"
            value={documentType}
            onChange={(e) => setDocumentType(e.target.value)}
          >
            <option value="">No document attachment</option>
            <option value="quotation_pdf">Approved Quotation PDF</option>
            <option value="invoice_pdf">Approved Invoice PDF</option>
            <option value="lr_document">LR / Dispatch Document</option>
          </select>
        </div>
        <input
          type="text"
          className="border-border bg-background w-full rounded-md border px-2.5 py-1.5 text-xs"
          value={messageTemplate}
          onChange={(e) => setMessageTemplate(e.target.value)}
        />
        <Button type="button" size="sm" disabled={creating} onClick={handleCreate}>
          {creating ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Plus className="mr-1.5 h-3.5 w-3.5" />}
          Add Automation Rule
        </Button>

        {loading ? (
          <p className="text-muted-foreground text-xs">Loading rules...</p>
        ) : (
          <div className="space-y-2 pt-2">
            {rules.map((r) => (
              <div key={r.id} className="border-border flex items-center justify-between rounded-lg border p-2.5 text-xs">
                <div>
                  <p className="font-medium">{r.name}</p>
                  <p className="text-muted-foreground font-mono text-[11px]">
                    {r.triggerEvent} {r.documentType ? `· ${r.documentType}` : ''}
                  </p>
                </div>
                <Button type="button" size="sm" variant="outline" className="h-7 text-[11px]" onClick={() => toggleRule(r)}>
                  <Play className="mr-1 h-3 w-3" />
                  {r.isEnabled ? 'Enabled' : 'Disabled'}
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="border-border bg-card space-y-2 rounded-xl border p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Automation Activity ({runs.length})</h3>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter by status"
              className="border-border bg-background h-7 rounded-md border px-2 text-xs"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="all">All statuses</option>
              <option value="completed">Completed</option>
              <option value="awaiting_approval">Awaiting approval</option>
              <option value="failed">Failed</option>
              <option value="cancelled">Cancelled</option>
              <option value="dead_letter">Dead letter</option>
            </select>
            <select
              aria-label="Filter by event"
              className="border-border bg-background h-7 rounded-md border px-2 text-xs"
              value={eventFilter}
              onChange={(e) => setEventFilter(e.target.value)}
            >
              <option value="all">All events</option>
              <option value="quotation.approved">quotation.approved</option>
              <option value="lead.created">lead.created</option>
              <option value="lead.assigned">lead.assigned</option>
              <option value="invoice.created">invoice.created</option>
              <option value="dispatch.updated">dispatch.updated</option>
            </select>
            <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={load}>
              <RefreshCw className="mr-1 h-3 w-3" />
              Refresh
            </Button>
          </div>
        </div>
        {runs.filter((r) => (statusFilter === 'all' || r.status === statusFilter) && (eventFilter === 'all' || r.eventType === eventFilter)).length === 0 ? (
          <p className="text-muted-foreground text-xs">No webhook automation runs yet.</p>
        ) : (
          <div className="space-y-2">
            {runs
              .filter((r) => (statusFilter === 'all' || r.status === statusFilter) && (eventFilter === 'all' || r.eventType === eventFilter))
              .map((run) => (
              <div key={run.id} className="border-border flex flex-wrap items-center justify-between gap-2 rounded-lg border p-2.5 text-xs">
                <div>
                  <span className="font-mono font-semibold">{run.eventType}</span> ·{' '}
                  <span>{run.customerPhone || 'No phone'}</span> ·{' '}
                  <span className="font-medium">{run.status}</span>
                  {run.documentStatus && <span className="text-muted-foreground"> · {run.documentStatus}</span>}
                  {run.failureReason && <p className="text-destructive text-[11px]">{run.failureReason}</p>}
                </div>
                {(run.status === 'failed' || run.status === 'dead_letter') && (
                  <Button type="button" size="sm" variant="outline" className="h-7 text-[11px]" onClick={() => replayRun(run.id)}>
                    Replay
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
