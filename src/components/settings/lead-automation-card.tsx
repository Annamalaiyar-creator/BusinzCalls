'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Loader2, Sparkles } from 'lucide-react';
import {
  QUALIFYING_SALES_INTENTS,
  type CustomerIntent,
} from '@/lib/leads/intent-and-extraction';
import type {
  LeadAssignmentMode,
  LeadAutomationMode,
  LeadAutomationSettings,
} from '@/lib/leads/automation-service';

interface IntegrationOption {
  id: string;
  name: string;
  app_type?: string;
}

interface AgentOption {
  id: string;
  name: string;
}

export function LeadAutomationCard() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [role, setRole] = useState<string>('admin');
  const [settings, setSettings] = useState<LeadAutomationSettings | null>(null);
  const [integrations, setIntegrations] = useState<IntegrationOption[]>([]);
  const [agents, setAgents] = useState<AgentOption[]>([]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [setRes, intRes, agRes] = await Promise.all([
          fetch('/api/leads/automation'),
          fetch('/api/integrations'),
          fetch('/api/ai/agents'),
        ]);
        const setJson = await setRes.json().catch(() => ({}));
        const intJson = await intRes.json().catch(() => ({}));
        const agJson = await agRes.json().catch(() => ({}));
        if (!active) return;
        if (setJson.settings) setSettings(setJson.settings);
        if (setJson.role) setRole(setJson.role);
        if (Array.isArray(intJson.integrations)) setIntegrations(intJson.integrations);
        if (Array.isArray(agJson.agents)) setAgents(agJson.agents);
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
      const res = await fetch('/api/leads/automation', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Failed to save lead automation settings');
        return;
      }
      setSettings(json.settings);
      toast.success('Lead automation settings saved');
    } finally {
      setSaving(false);
    }
  };

  if (loading || !settings) {
    return (
      <div className="border-border bg-card rounded-xl border p-5 text-sm">
        <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />
        Loading lead automation settings...
      </div>
    );
  }

  const toggleIntent = (intent: CustomerIntent) => {
    const exists = settings.qualifyingIntents.includes(intent);
    setSettings({
      ...settings,
      qualifyingIntents: exists
        ? settings.qualifyingIntents.filter((i) => i !== intent)
        : [...settings.qualifyingIntents, intent],
    });
  };

  const toggleAgent = (agentId: string) => {
    const exists = settings.participatingAgentIds.includes(agentId);
    setSettings({
      ...settings,
      participatingAgentIds: exists
        ? settings.participatingAgentIds.filter((id) => id !== agentId)
        : [...settings.participatingAgentIds, agentId],
    });
  };

  return (
    <div className="border-border bg-card space-y-4 rounded-xl border p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-base font-semibold">
            <Sparkles className="text-primary h-4 w-4" />
            Automatic Lead Creation & CRM Sync
          </h3>
          <p className="text-muted-foreground mt-0.5 text-xs">
            Identify genuine sales enquiries and sync structured leads to your connected CRM.
          </p>
        </div>
        <Button type="button" size="sm" disabled={saving} onClick={handleSave}>
          {saving && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
          Save Lead Settings
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs">
          <span className="font-medium">Automation Mode</span>
          <select
            className="border-border bg-background w-full rounded-md border px-2.5 py-1.5 text-xs"
            value={settings.mode}
            onChange={(e) => {
              const mode = e.target.value as LeadAutomationMode;
              setSettings({
                ...settings,
                mode,
                ownerAuthorizedAutomatic:
                  mode === 'automatic' && role === 'owner' ? true : settings.ownerAuthorizedAutomatic,
              });
            }}
          >
            <option value="disabled">Disabled (Default)</option>
            <option value="test_only">Test only (Simulate without CRM write)</option>
            <option value="approval_required">Approval required</option>
            <option value="automatic" disabled={role !== 'owner'}>
              Automatic {role !== 'owner' ? '(Workspace Owner only)' : ''}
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
          <span className="font-medium">Assignment Method</span>
          <select
            className="border-border bg-background w-full rounded-md border px-2.5 py-1.5 text-xs"
            value={settings.assignmentMode}
            onChange={(e) =>
              setSettings({ ...settings, assignmentMode: e.target.value as LeadAssignmentMode })
            }
          >
            <option value="unassigned">Unassigned</option>
            <option value="crm_default">CRM default assignment rules</option>
            <option value="specific_employee">Specific employee</option>
            <option value="existing_customer_owner">Existing customer owner</option>
            <option value="department">Department-based</option>
            <option value="round_robin">Round-robin</option>
          </select>
        </label>

        <label className="space-y-1 text-xs">
          <span className="font-medium">Default Lead Source</span>
          <input
            type="text"
            className="border-border bg-background w-full rounded-md border px-2.5 py-1.5 text-xs"
            value={settings.leadSource}
            onChange={(e) => setSettings({ ...settings, leadSource: e.target.value })}
          />
        </label>
      </div>

      <div className="space-y-1.5 text-xs">
        <span className="font-medium">Qualifying Sales Intents</span>
        <div className="flex flex-wrap gap-1.5">
          {QUALIFYING_SALES_INTENTS.map((intent) => {
            const active = settings.qualifyingIntents.includes(intent);
            return (
              <button
                key={intent}
                type="button"
                onClick={() => toggleIntent(intent)}
                className={`rounded-full border px-2.5 py-1 text-[11px] ${
                  active
                    ? 'border-primary bg-primary/10 text-primary font-medium'
                    : 'border-border text-muted-foreground'
                }`}
              >
                {intent.replace(/_/g, ' ')}
              </button>
            );
          })}
        </div>
      </div>

      {agents.length > 0 && (
        <div className="space-y-1.5 text-xs">
          <span className="font-medium">Participating AI Agents (empty = all agents)</span>
          <div className="flex flex-wrap gap-1.5">
            {agents.map((ag) => {
              const active = settings.participatingAgentIds.includes(ag.id);
              return (
                <button
                  key={ag.id}
                  type="button"
                  onClick={() => toggleAgent(ag.id)}
                  className={`rounded-full border px-2.5 py-1 text-[11px] ${
                    active
                      ? 'border-primary bg-primary/10 text-primary font-medium'
                      : 'border-border text-muted-foreground'
                  }`}
                >
                  {ag.name}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
