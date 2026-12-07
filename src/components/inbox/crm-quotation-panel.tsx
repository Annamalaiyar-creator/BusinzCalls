'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Download, FileText, Loader2, RefreshCw } from 'lucide-react';
import type { ConversationCrmQuotationRecord } from '@/lib/quotations/automation-service';

export function CrmQuotationPanel({ conversationId }: { conversationId: string }) {
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [quotation, setQuotation] = useState<ConversationCrmQuotationRecord | null>(null);
  const [crmConnected, setCrmConnected] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/inbox/conversations/${conversationId}/crm-quotation`);
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        setQuotation(json.quotation ?? null);
        setCrmConnected(Boolean(json.crmConnected));
      }
    } finally {
      setLoading(false);
    }
  }, [conversationId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRequestOrRevise = async () => {
    setSubmitting(true);
    try {
      const res = await fetch(`/api/inbox/conversations/${conversationId}/crm-quotation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Quotation request failed');
        return;
      }
      if (json.record) setQuotation(json.record);
      toast.success(`Quotation ${json.record?.crmQuotationNumber || 'updated'} (${json.status})`);
      await load();
    } finally {
      setSubmitting(false);
    }
  };

  const isApproved =
    quotation?.approvalStatus === 'Approved' ||
    quotation?.quotationStatus === 'Approved' ||
    quotation?.quotationStatus === 'Confirmed';

  return (
    <div className="space-y-2">
      <div className="text-muted-foreground flex items-center justify-between px-1 text-xs font-medium tracking-wider uppercase">
        <span className="flex items-center gap-1.5">
          <FileText className="h-3 w-3" />
          CRM Quotation
        </span>
      </div>

      {loading ? (
        <p className="text-muted-foreground px-1 text-xs">Loading CRM quotation...</p>
      ) : (
        <div className="bg-muted/50 space-y-1.5 rounded-lg p-2.5 text-xs">
          <div>
            <span className="text-muted-foreground">Quotation: </span>
            <strong>{quotation?.crmQuotationNumber || 'Not requested'}</strong>
          </div>
          {quotation && (
            <>
              <div>
                <span className="text-muted-foreground">Status: </span>
                <span>{quotation.quotationStatus}</span> ·{' '}
                <span className="text-muted-foreground">Approval: </span>
                <strong>{quotation.approvalStatus}</strong>
              </div>
              <div>
                <span className="text-muted-foreground">Total: </span>
                <strong>
                  {quotation.currency} {quotation.totalAmount.toLocaleString('en-IN')}
                </strong>{' '}
                <span className="text-muted-foreground">
                  (Items: {quotation.lineItems.length})
                </span>
              </div>
              {quotation.lastSyncedAt && (
                <div className="text-muted-foreground text-[10px]">
                  Synced: {new Date(quotation.lastSyncedAt).toLocaleString()}
                </div>
              )}
            </>
          )}
          <div className="flex flex-wrap gap-1.5 pt-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-[11px]"
              disabled={submitting || !crmConnected}
              onClick={handleRequestOrRevise}
            >
              {submitting ? (
                <Loader2 className="mr-1 h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="mr-1 h-3 w-3" />
              )}
              {quotation?.crmQuotationNumber ? 'Request Revision' : 'Request Quotation'}
            </Button>
            {quotation?.crmQuotationNumber && isApproved && (
              <a
                href={`/api/inbox/conversations/${conversationId}/crm-quotation?download=pdf`}
                className="border-border bg-background hover:bg-accent inline-flex h-7 items-center rounded-md border px-2 text-[11px] font-medium"
              >
                <Download className="mr-1 h-3 w-3" />
                PDF
              </a>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
