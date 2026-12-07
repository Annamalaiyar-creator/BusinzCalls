'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { FileText, Loader2 } from 'lucide-react';
import type {
  QuotationAutomationMode,
  QuotationAutomationSettings,
} from '@/lib/quotations/automation-service';

interface IntegrationOption {
  id: string;
  name: string;
}

export function QuotationAutomationCard() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [role, setRole] = useState<string>('admin');
  const [settings, setSettings] = useState<QuotationAutomationSettings | null>(null);
  const [integrations, setIntegrations] = useState<IntegrationOption[]>([]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [qRes, intRes] = await Promise.all([
          fetch('/api/quotations/automation'),
          fetch('/api/integrations'),
        ]);
        const qJson = await qRes.json().catch(() => ({}));
        const intJson = await intRes.json().catch(() => ({}));
        if (!active) return;
        if (qJson.settings) setSettings(qJson.settings);
        if (qJson.role) setRole(qJson.role);
        if (Array.isArray(intJson.integrations)) setIntegrations(intJson.integrations);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const handleSave = async () => {
    if (!settings) return;
    setSaving(true);
    try {
      const res = await fetch('/api/quotations/automation', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Failed to save quotation automation settings');
        return;
      }
      setSettings(json.settings);
      toast.success('Quotation automation settings saved');
    } finally {
      setSaving(false);
    }
  };

  if (loading || !settings) {
    return (
      <div className="border-border bg-card rounded-xl border p-5 text-sm">
        <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />
        Loading quotation automation settings...
      </div>
    );
  }

  return (
    <div className="border-border bg-card space-y-4 rounded-xl border p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-base font-semibold">
            <FileText className="text-primary h-4 w-4" />
            Automatic Quotation Generation
          </h3>
          <p className="text-muted-foreground mt-0.5 text-xs">
            Prepare multi-product CRM quotation requests using authoritative CRM pricing, tax, and approval rules.
          </p>
        </div>
        <Button type="button" size="sm" disabled={saving} onClick={handleSave}>
          {saving && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
          Save Quotation Settings
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs">
          <span className="font-medium">Quotation Mode</span>
          <select
            className="border-border bg-background w-full rounded-md border px-2.5 py-1.5 text-xs"
            value={settings.mode}
            onChange={(e) => {
              const mode = e.target.value as QuotationAutomationMode;
              setSettings({
                ...settings,
                mode,
                ownerAuthorizedAutomatic:
                  mode === 'automatic' && role === 'owner' ? true : settings.ownerAuthorizedAutomatic,
              });
            }}
          >
            <option value="disabled">Disabled (Default)</option>
            <option value="test_only">Test only</option>
            <option value="draft_only">Draft only</option>
            <option value="approval_required">Approval required</option>
            <option value="automatic" disabled={role !== 'owner'}>
              Automatic submission {role !== 'owner' ? '(Workspace Owner only)' : ''}
            </option>
          </select>
        </label>

        <label className="space-y-1 text-xs">
          <span className="font-medium">Connected CRM</span>
          <select
            className="border-border bg-background w-full rounded-md border px-2.5 py-1.5 text-xs"
            value={settings.integrationId ?? ''}
            onChange={(e) => setSettings({ ...settings, integrationId: e.target.value || null })}
          >
            <option value="">None selected</option>
            {integrations.map((int) => (
              <option key={int.id} value={int.id}>
                {int.name}
              </option>
            ))}
          </select>
        </label>

        <label className="space-y-1 text-xs">
          <span className="font-medium">Default Payment Terms</span>
          <input
            type="text"
            className="border-border bg-background w-full rounded-md border px-2.5 py-1.5 text-xs"
            value={settings.defaultPaymentTerms}
            onChange={(e) => setSettings({ ...settings, defaultPaymentTerms: e.target.value })}
          />
        </label>

        <label className="flex items-center gap-2 pt-5 text-xs">
          <input
            type="checkbox"
            checked={settings.createOnPriceEnquiry}
            onChange={(e) => setSettings({ ...settings, createOnPriceEnquiry: e.target.checked })}
          />
          <span>Allow quotation creation on price enquiry alone</span>
        </label>
      </div>
    </div>
  );
}
