'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Database, Loader2, RefreshCw } from 'lucide-react';
import type { ConversationCrmLeadRecord } from '@/lib/leads/automation-service';
import type { ConversationSalesContext } from '@/lib/ai/sales-context';

export function CrmLeadPanel({ conversationId }: { conversationId: string }) {
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [lead, setLead] = useState<ConversationCrmLeadRecord | null>(null);
  const [salesContext, setSalesContext] = useState<ConversationSalesContext | null>(null);
  const [crmConnected, setCrmConnected] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/inbox/conversations/${conversationId}/crm-lead`);
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        setLead(json.lead ?? null);
        setSalesContext(json.salesContext ?? null);
        setCrmConnected(Boolean(json.crmConnected));
      }
    } finally {
      setLoading(false);
    }
  }, [conversationId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleAction = async (action: 'create' | 'sync' | 'toggle_automation', disabled?: boolean) => {
    setSyncing(true);
    try {
      const res = await fetch(`/api/inbox/conversations/${conversationId}/crm-lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, disabled }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'CRM lead action failed');
        return;
      }
      if (json.record) setLead(json.record);
      else if (json.lead !== undefined) setLead(json.lead);
      toast.success(
        action === 'toggle_automation'
          ? 'Updated conversation lead automation'
          : `Lead status: ${json.status || 'updated'}`
      );
      await load();
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="text-muted-foreground flex items-center justify-between px-1 text-xs font-medium tracking-wider uppercase">
        <span className="flex items-center gap-1.5">
          <Database className="h-3 w-3" />
          CRM Lead
        </span>
        <span
          className={`rounded px-1.5 py-0.5 text-[10px] font-medium normal-case ${
            crmConnected
              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
              : 'bg-muted text-muted-foreground'
          }`}
        >
          {crmConnected ? 'CRM Connected' : 'Not configured'}
        </span>
      </div>

      {loading ? (
        <p className="text-muted-foreground px-1 text-xs">Loading CRM lead...</p>
      ) : (
        <div className="bg-muted/50 space-y-1.5 rounded-lg p-2.5 text-xs">
          <div>
            <span className="text-muted-foreground">Lead: </span>
            <strong>{lead?.crmLeadNumber || lead?.crmLeadId || 'Not created'}</strong>
            {lead?.syncStatus && (
              <span className="text-muted-foreground ml-1.5">({lead.syncStatus})</span>
            )}
          </div>
          {lead?.assignedEmployeeName && (
            <div>
              <span className="text-muted-foreground">Salesperson: </span>
              <span>{lead.assignedEmployeeName}</span>
            </div>
          )}
          {(lead?.extractedFields?.productRequirements || salesContext?.productName) && (
            <div>
              <span className="text-muted-foreground">Requirement: </span>
              <span>
                {lead?.extractedFields?.productRequirements ||
                  `${salesContext?.productName ?? ''} ${salesContext?.productCode ? `(${salesContext.productCode})` : ''}`}
              </span>
            </div>
          )}
          {(lead?.extractedFields?.quantity ?? salesContext?.requestedQuantity) !== null && (
            <div>
              <span className="text-muted-foreground">Qty: </span>
              <span>{lead?.extractedFields?.quantity ?? salesContext?.requestedQuantity}</span>
            </div>
          )}
          {lead?.lastSyncedAt && (
            <div className="text-muted-foreground text-[10px]">
              Synced: {new Date(lead.lastSyncedAt).toLocaleString()}
            </div>
          )}
          {lead?.lastError && (
            <div className="text-destructive text-[11px]">{lead.lastError}</div>
          )}
          <div className="flex flex-wrap gap-1.5 pt-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-[11px]"
              disabled={syncing || !crmConnected}
              onClick={() => handleAction(lead?.crmLeadId ? 'sync' : 'create')}
            >
              {syncing ? (
                <Loader2 className="mr-1 h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="mr-1 h-3 w-3" />
              )}
              {lead?.crmLeadId ? 'Sync Lead' : 'Create Lead'}
            </Button>
            {lead && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-[11px]"
                disabled={syncing}
                onClick={() =>
                  handleAction('toggle_automation', !lead.automationDisabledForConversation)
                }
              >
                {lead.automationDisabledForConversation ? 'Enable Auto-Lead' : 'Disable Auto-Lead'}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
