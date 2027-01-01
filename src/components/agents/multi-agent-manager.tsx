'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  Archive,
  Bot,
  Copy,
  Edit3,
  Loader2,
  Play,
  Plus,
  Power,
  ShieldCheck,
} from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { fetchAccountMembers, memberLabel } from '@/lib/account/members';
import { formatWhatsAppConnectionLabel } from '@/lib/whatsapp/connection-label';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { AiProvider } from '@/lib/ai/types';
import type { MultiAgentReplyMode, SafeAiAgent } from '@/lib/ai/agents';
import type { CrmToolDefinition } from '@/lib/ai/crm-tools';
import type { AccountMember } from '@/types';

interface WaAccountSummary {
  id: string;
  display_name: string | null;
  display_phone_number: string | null;
  phone_number_id: string;
}

interface KnowledgeDocSummary {
  id: string;
  title: string;
  category?: string;
  is_shared?: boolean;
}

interface AgentMetric {
  agent_id: string | null;
  total_events: string;
  sent_count: string;
  handoff_count: string;
  total_tokens: string;
}

const MASKED_KEY = '••••••••••••••••';

function normalizeBaseUrl(url: string | null | undefined): string {
  return (url ?? '').trim().replace(/\/+$/, '');
}

const PROVIDER_PRESETS: Array<{
  id: string;
  label: string;
  provider: AiProvider;
  baseUrl: string | null;
  defaultModel: string;
}> = [
    { id: 'openai', label: 'OpenAI', provider: 'openai', baseUrl: null, defaultModel: 'gpt-5.4-mini' },
    { id: 'anthropic', label: 'Anthropic', provider: 'anthropic', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' },
    { id: 'groq', label: 'Groq (Free Tier)', provider: 'openai_compatible', baseUrl: 'https://api.groq.com/openai/v1', defaultModel: 'openai/gpt-oss-20b' },
    { id: 'gemini', label: 'Google Gemini', provider: 'openai_compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', defaultModel: 'gemini-2.5-flash-lite' },
    { id: 'openrouter', label: 'OpenRouter', provider: 'openai_compatible', baseUrl: 'https://openrouter.ai/api/v1', defaultModel: 'openai/gpt-4o-mini' },
    { id: 'mistral', label: 'Mistral', provider: 'openai_compatible', baseUrl: 'https://api.mistral.ai/v1', defaultModel: 'mistral-small-latest' },
    { id: 'ollama', label: 'Ollama (Local Free)', provider: 'openai_compatible', baseUrl: 'http://localhost:11434/v1', defaultModel: 'llama3.2' },
    { id: 'lmstudio', label: 'LM Studio (Local Free)', provider: 'openai_compatible', baseUrl: 'http://localhost:1234/v1', defaultModel: 'local-model' },
    { id: 'custom', label: 'Custom OpenAI-Compatible', provider: 'openai_compatible', baseUrl: '', defaultModel: 'model-id' },
  ];

type EditorSection =
  | 'general'
  | 'model'
  | 'instructions'
  | 'knowledge'
  | 'assignments'
  | 'automation'
  | 'integrations'
  | 'test';

const SECTIONS: Array<{ key: EditorSection; label: string }> = [
  { key: 'general', label: '1. General' },
  { key: 'model', label: '2. AI Model' },
  { key: 'instructions', label: '3. Instructions' },
  { key: 'knowledge', label: '4. Knowledge Base' },
  { key: 'assignments', label: '5. Assignments' },
  { key: 'automation', label: '6. Automation & Handover' },
  { key: 'integrations', label: '7. Integrations' },
  { key: 'test', label: '8. Test Agent' },
];

export function MultiAgentManager() {
  const { accountRole } = useAuth();
  const isAdmin = accountRole ? canEditSettings(accountRole) : false;

  const [agents, setAgents] = useState<SafeAiAgent[]>([]);
  const [metrics, setMetrics] = useState<AgentMetric[]>([]);
  const [crmTools, setCrmTools] = useState<CrmToolDefinition[]>([]);
  const [waAccounts, setWaAccounts] = useState<WaAccountSummary[]>([]);
  const [members, setMembers] = useState<AccountMember[]>([]);
  const [docs, setDocs] = useState<KnowledgeDocSummary[]>([]);
  const [loading, setLoading] = useState(true);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [section, setSection] = useState<EditorSection>('general');
  const [saving, setSaving] = useState(false);

  // Form state
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [department, setDepartment] = useState('');
  const [isActive, setIsActive] = useState(true);
  const [isDefault, setIsDefault] = useState(false);

  const [presetId, setPresetId] = useState('openai');
  const [provider, setProvider] = useState<AiProvider>('openai');
  const [model, setModel] = useState('gpt-5.4-mini');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [apiKeyEdited, setApiKeyEdited] = useState(false);
  const [hasStoredApiKey, setHasStoredApiKey] = useState(false);
  const [temperature, setTemperature] = useState(0.4);
  const [maxTokens, setMaxTokens] = useState(500);
  const [contextMsgs, setContextMsgs] = useState(12);

  const [systemPrompt, setSystemPrompt] = useState('');
  const [language, setLanguage] = useState('auto');

  const [selectedDocs, setSelectedDocs] = useState<string[]>([]);
  const [assignedWaIds, setAssignedWaIds] = useState<string[]>([]);
  const [assignedEmployeeIds, setAssignedEmployeeIds] = useState<string[]>([]);
  const [assignedDept, setAssignedDept] = useState('');

  const [replyMode, setReplyMode] = useState<MultiAgentReplyMode>('disabled');
  const [testNumbersRaw, setTestNumbersRaw] = useState('');
  const [workingHoursEnabled, setWorkingHoursEnabled] = useState(false);
  const [handoverKeywordsRaw, setHandoverKeywordsRaw] = useState(
    'human, agent, complaint, dispute, refund'
  );
  const [mindAgentIds, setMindAgentIds] = useState<string[]>([]);
  const [mindKeywordsRaw, setMindKeywordsRaw] = useState('');
  const [handoffAgentId, setHandoffAgentId] = useState<string>('none');
  const [crmFlags, setCrmFlags] = useState<Record<string, boolean>>({});

  // Safe test playground inside editor
  const [testMsg, setTestMsg] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    reply: string;
    handoff: boolean;
    handoverTrigger?: { triggered: boolean; reason?: string };
    referencedKnowledge: string[];
    executedTools?: Array<{
      toolName: string;
      integrationName: string;
      status: string;
      ok: boolean;
      durationMs: number;
      error?: string;
    }>;
    responseTimeMs: number;
    usage: { totalTokens: number } | null;
  } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [agRes, waRes, memList, kbRes] = await Promise.all([
        fetch('/api/ai/agents'),
        fetch('/api/whatsapp/accounts'),
        fetchAccountMembers(),
        fetch('/api/ai/knowledge'),
      ]);
      const agJson = await agRes.json().catch(() => ({}));
      if (agRes.ok) {
        setAgents(Array.isArray(agJson.agents) ? agJson.agents : []);
        setMetrics(Array.isArray(agJson.metrics) ? agJson.metrics : []);
        setCrmTools(Array.isArray(agJson.crmTools) ? agJson.crmTools : []);
      }
      const waJson = await waRes.json().catch(() => ({}));
      if (waRes.ok && Array.isArray(waJson.accounts)) {
        setWaAccounts(waJson.accounts);
      }
      setMembers(memList);
      const kbJson = await kbRes.json().catch(() => ({}));
      if (kbRes.ok && Array.isArray(kbJson.documents)) {
        setDocs(kbJson.documents);
      }
    } catch {
      toast.error('Failed to load AI agents');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openCreate = () => {
    setEditingId(null);
    setSection('general');
    setName('');
    setDescription('');
    setDepartment('');
    setIsActive(true);
    setIsDefault(false);
    setPresetId('openai');
    setProvider('openai');
    setModel('gpt-5.4-mini');
    setBaseUrl('');
    setApiKey('');
    setApiKeyEdited(false);
    setHasStoredApiKey(false);
    setTemperature(0.4);
    setMaxTokens(500);
    setContextMsgs(12);
    setSystemPrompt('');
    setLanguage('auto');
    setSelectedDocs([]);
    setAssignedWaIds([]);
    setAssignedEmployeeIds([]);
    setAssignedDept('');
    setReplyMode('disabled');
    setTestNumbersRaw('');
    setWorkingHoursEnabled(false);
    setHandoverKeywordsRaw('human, agent, complaint, dispute, refund');
    setMindAgentIds([]);
    setMindKeywordsRaw('');
    setHandoffAgentId('none');
    setCrmFlags({});
    setTestResult(null);
    setEditorOpen(true);
  };

  const openEdit = (ag: SafeAiAgent, startSection: EditorSection = 'general') => {
    setEditingId(ag.id);
    setSection(startSection);
    setName(ag.name);
    setDescription(ag.description ?? '');
    setDepartment(ag.department ?? '');
    setIsActive(ag.is_active);
    setIsDefault(ag.is_default);
    const matchedPreset =
      PROVIDER_PRESETS.find(
        (p) =>
          p.provider === ag.provider &&
          normalizeBaseUrl(p.baseUrl) === normalizeBaseUrl(ag.base_url)
      ) || PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1];
    setPresetId(matchedPreset.id);
    setProvider(ag.provider);
    setModel(ag.model);
    setBaseUrl(ag.base_url ?? '');
    setHasStoredApiKey(Boolean(ag.has_api_key));
    setApiKey(ag.has_api_key ? MASKED_KEY : '');
    setApiKeyEdited(false);
    setTemperature(ag.temperature);
    setMaxTokens(ag.max_tokens);
    setContextMsgs(ag.context_window_messages);
    setSystemPrompt(ag.system_prompt ?? '');
    setLanguage(ag.language || 'auto');
    setSelectedDocs(ag.knowledge_document_ids ?? []);
    setAssignedWaIds(
      (ag.assignments ?? [])
        .filter((a) => a.scope_type === 'whatsapp_config')
        .map((a) => a.scope_id)
    );
    setAssignedEmployeeIds(
      (ag.assignments ?? [])
        .filter((a) => a.scope_type === 'employee')
        .map((a) => a.scope_id)
    );
    const deptAssign = (ag.assignments ?? []).find((a) => a.scope_type === 'department');
    setAssignedDept(deptAssign?.scope_id ?? '');
    setReplyMode(ag.reply_mode);
    setTestNumbersRaw((ag.approved_test_numbers ?? []).join(', '));
    setWorkingHoursEnabled(Boolean(ag.working_hours?.enabled));
    setHandoverKeywordsRaw(
      (ag.handover_rules?.keywords ?? ['human', 'agent', 'complaint']).join(', ')
    );
    setMindAgentIds(ag.handover_rules?.mind_agent_ids ?? []);
    setMindKeywordsRaw((ag.handover_rules?.mind_keywords ?? []).join(', '));
    setHandoffAgentId(ag.handoff_agent_id ?? 'none');
    setCrmFlags(ag.crm_tools_enabled ?? {});
    setTestResult(null);
    setEditorOpen(true);
  };

  const handlePresetChange = (id: string) => {
    setPresetId(id);
    const p = PROVIDER_PRESETS.find((x) => x.id === id);
    if (p) {
      const nextBaseUrl = p.baseUrl ?? '';
      const endpointChanged =
        p.provider !== provider ||
        normalizeBaseUrl(nextBaseUrl) !== normalizeBaseUrl(baseUrl);
      setProvider(p.provider);
      setBaseUrl(nextBaseUrl);
      setModel(p.defaultModel);
      if (endpointChanged) {
        setApiKey('');
        setApiKeyEdited(false);
        setHasStoredApiKey(false);
      }
    }
  };

  const handleSave = async () => {
    if (!name.trim() || !model.trim()) {
      toast.error('Agent name and model are required.');
      return;
    }
    const isLocalUrl =
      provider === 'openai_compatible' &&
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(baseUrl.trim());
    if (!editingId && !apiKey.trim() && !isLocalUrl) {
      toast.error('API key is required for a new agent.');
      return;
    }
    setSaving(true);
    try {
      const assignments: Array<{ scope_type: string; scope_id: string }> = [];
      for (const wid of assignedWaIds) {
        assignments.push({ scope_type: 'whatsapp_config', scope_id: wid });
      }
      for (const eid of assignedEmployeeIds) {
        assignments.push({ scope_type: 'employee', scope_id: eid });
      }
      if (assignedDept.trim()) {
        assignments.push({ scope_type: 'department', scope_id: assignedDept.trim() });
      }
      if (isDefault) {
        assignments.push({ scope_type: 'workspace', scope_id: 'default' });
      }

      const trimmedKey = apiKey.trim();
      const safeKey =
        trimmedKey && trimmedKey !== MASKED_KEY ? trimmedKey : '';
      const payload: Record<string, unknown> = {
        name: name.trim(),
        description: description.trim() || null,
        department: department.trim() || null,
        provider,
        model: model.trim(),
        base_url: provider === 'openai_compatible' ? baseUrl.trim() || null : null,
        system_prompt: systemPrompt || null,
        language,
        temperature,
        max_tokens: maxTokens,
        context_window_messages: contextMsgs,
        reply_mode: replyMode,
        approved_test_numbers: testNumbersRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        working_hours: { enabled: workingHoursEnabled },
        handover_rules: {
          keywords: handoverKeywordsRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          auto_pause_on_takeover: true,
          mind_agent_ids: mindAgentIds.filter((id) => id !== editingId),
          mind_keywords: mindKeywordsRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        },
        handoff_agent_id: handoffAgentId === 'none' ? null : handoffAgentId,
        crm_tools_enabled: crmFlags,
        knowledge_document_ids: selectedDocs,
        assignments,
        is_active: isActive,
        is_default: isDefault,
      };
      if (!editingId) {
        payload.api_key = safeKey || (isLocalUrl ? 'local-free' : '');
      } else if (apiKeyEdited) {
        if (safeKey) {
          payload.api_key = safeKey;
        } else if (isLocalUrl) {
          payload.api_key = 'local-free';
        }
      }

      const res = await fetch(
        editingId ? `/api/ai/agents/${editingId}` : '/api/ai/agents',
        {
          method: editingId ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Failed to save AI agent');
        return;
      }
      toast.success(editingId ? 'AI agent updated' : 'AI agent created');
      setEditorOpen(false);
      await load();
    } finally {
      setSaving(false);
    }
  };

  const handleDuplicate = async (id: string) => {
    const res = await fetch(`/api/ai/agents/${id}/duplicate`, { method: 'POST' });
    if (!res.ok) {
      toast.error('Failed to duplicate agent');
      return;
    }
    toast.success('Agent duplicated (disabled by default)');
    await load();
  };

  const handleToggleActive = async (ag: SafeAiAgent) => {
    const res = await fetch(`/api/ai/agents/${ag.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: !ag.is_active }),
    });
    if (!res.ok) {
      toast.error('Failed to update status');
      return;
    }
    await load();
  };

  const handleArchive = async (ag: SafeAiAgent) => {
    const res = await fetch(`/api/ai/agents/${ag.id}`, { method: 'DELETE' });
    if (!res.ok) {
      toast.error('Failed to archive agent');
      return;
    }
    toast.success('Agent archived (historical audit logs preserved)');
    await load();
  };

  const handleRunTest = async () => {
    if (!editingId || !testMsg.trim()) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch(`/api/ai/agents/${editingId}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: testMsg.trim() }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Simulation failed');
        return;
      }
      setTestResult(json);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-4">
          <div>
            <CardTitle className="text-base">AI Agents</CardTitle>
            <p className="text-muted-foreground mt-0.5 text-xs">
              Configure independent AI agents per WhatsApp number, employee, or department.
            </p>
          </div>
          {isAdmin && (
            <Button type="button" size="sm" onClick={openCreate}>
              <Plus className="mr-1.5 h-3.5 w-3.5" />
              Create Agent
            </Button>
          )}
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="text-muted-foreground flex items-center gap-2 py-4 text-sm">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading AI agents...
            </div>
          ) : agents.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No AI agents configured yet. Create an agent to assign per number, employee, or
              department.
            </p>
          ) : (
            <div className="space-y-2.5">
              {agents.map((ag) => {
                const waAssigns = (ag.assignments ?? []).filter(
                  (a) => a.scope_type === 'whatsapp_config'
                ).length;
                const empAssigns = (ag.assignments ?? []).filter(
                  (a) => a.scope_type === 'employee'
                ).length;
                const metric = metrics.find((m) => m.agent_id === ag.id);
                return (
                  <div
                    key={ag.id}
                    className="border-border flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3.5"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Bot className="text-primary h-4 w-4" />
                        <span className="text-sm font-semibold">{ag.name}</span>
                        {ag.is_default && (
                          <span className="bg-primary/10 text-primary rounded px-1.5 py-0.5 text-[11px] font-medium">
                            Workspace Default
                          </span>
                        )}
                        <span
                          className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${ag.is_active
                            ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                            : 'bg-muted text-muted-foreground'
                            }`}
                        >
                          {ag.is_active ? 'Active' : 'Inactive'}
                        </span>
                        <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[11px]">
                          Mode: {ag.reply_mode}
                        </span>
                      </div>
                      <div className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs">
                        <span>Dept: {ag.department || 'General'}</span>
                        <span>
                          Model: {ag.provider} / {ag.model}
                        </span>
                        <span>Numbers: {waAssigns}</span>
                        <span>Employees: {empAssigns}</span>
                        {metric && (
                          <span>
                            Replies: {metric.sent_count} · Handovers: {metric.handoff_count}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => openEdit(ag, 'test')}
                      >
                        <Play className="mr-1 h-3 w-3" /> Test
                      </Button>
                      {isAdmin && (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => openEdit(ag, 'general')}
                          >
                            <Edit3 className="mr-1 h-3 w-3" /> Edit
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => handleDuplicate(ag.id)}
                          >
                            <Copy className="mr-1 h-3 w-3" /> Duplicate
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => handleToggleActive(ag)}
                          >
                            <Power className="mr-1 h-3 w-3" />
                            {ag.is_active ? 'Disable' : 'Enable'}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => handleArchive(ag)}
                          >
                            <Archive className="mr-1 h-3 w-3" /> Archive
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogContent className="flex max-h-[90vh] w-[95vw] flex-col gap-0 overflow-hidden p-0 sm:min-h-[560px] sm:max-w-4xl">
          <DialogHeader className="border-border shrink-0 border-b px-6 py-4">
            <DialogTitle className="text-base font-semibold">
              {editingId ? `Edit Agent: ${name}` : 'Create AI Agent'}
            </DialogTitle>
            <DialogDescription className="text-xs">
              Configure model, instructions, knowledge, assignments, handover rules, and test
              safely.
            </DialogDescription>
          </DialogHeader>

          <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
            {/* Mobile horizontal section pills */}
            <div className="border-border flex shrink-0 gap-1.5 overflow-x-auto border-b px-4 py-2.5 sm:hidden">
              {SECTIONS.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => setSection(s.key)}
                  className={`shrink-0 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${section === s.key
                    ? 'border-primary/30 bg-primary-soft text-primary'
                    : 'border-border bg-background text-muted-foreground hover:text-foreground'
                    }`}
                >
                  {s.label}
                </button>
              ))}
            </div>

            {/* Desktop left vertical rail */}
            <nav className="border-border bg-card-2/60 hidden w-56 shrink-0 flex-col gap-0 overflow-y-auto border-r p-3 sm:flex">
              {SECTIONS.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => setSection(s.key)}
                  className={`flex w-full items-center rounded-lg px-3 py-1.5 text-left text-[13px] transition-colors ${section === s.key
                    ? 'bg-primary-soft text-primary font-medium'
                    : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
                    }`}
                >
                  {s.label}
                </button>
              ))}
            </nav>

            {/* Right content area */}
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5 text-sm">
              {section === 'general' && (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label className="text-xs font-medium">Agent Name</Label>
                      <Input
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="Enter agent name"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label className="text-xs font-medium">Department</Label>
                      <Input
                        value={department}
                        onChange={(e) => setDepartment(e.target.value)}
                        placeholder="Enter department"
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label className="text-xs font-medium">Description</Label>
                    <Input
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder="Enter description"
                    />
                  </div>
                  <div className="border-border/80 bg-card-2/50 divide-border/70 divide-y rounded-lg border">
                    <div className="flex items-center justify-between gap-4 px-3.5 py-3">
                      <div>
                        <p className="text-foreground text-xs font-medium">Active</p>
                        <p className="text-muted-foreground text-[11px]">
                          Allow this agent to handle assigned inbound conversations.
                        </p>
                      </div>
                      <Switch checked={isActive} onCheckedChange={setIsActive} />
                    </div>
                    <div className="flex items-center justify-between gap-4 px-3.5 py-3">
                      <div>
                        <p className="text-foreground text-xs font-medium">
                          Workspace Default Agent
                        </p>
                        <p className="text-muted-foreground text-[11px]">
                          Fallback when no number, department, or employee override matches.
                        </p>
                      </div>
                      <Switch checked={isDefault} onCheckedChange={setIsDefault} />
                    </div>
                  </div>
                </div>
              )}

              {section === 'model' && (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label className="text-xs font-medium">AI Provider</Label>
                      <Select
                        value={presetId}
                        onValueChange={(v) => v && handlePresetChange(v)}
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue>
                            {PROVIDER_PRESETS.find((p) => p.id === presetId)?.label ??
                              presetId}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {PROVIDER_PRESETS.map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1.5">
                      <Label className="text-xs font-medium">Model</Label>
                      <Input
                        value={model}
                        onChange={(e) => setModel(e.target.value)}
                        placeholder="Enter model"
                      />
                      {(presetId === 'groq' || presetId === 'ollama') && (
                        <div className="flex flex-wrap gap-1 pt-1">
                          {(presetId === 'groq'
                            ? ['openai/gpt-oss-20b', 'llama-3.1-8b-instant', 'qwen/qwen3-32b']
                            : ['llama3.2', 'qwen2.5:7b', 'mistral', 'deepseek-r1:8b']
                          ).map((m) => (
                            <button
                              key={m}
                              type="button"
                              onClick={() => setModel(m)}
                              className="bg-muted hover:bg-muted/80 text-foreground rounded px-1.5 py-0.5 font-mono text-[10px]"
                            >
                              {m}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  {provider === 'openai_compatible' && (
                    <div className="space-y-1.5">
                      <Label className="text-xs font-medium">Base URL</Label>
                      <Input
                        value={baseUrl}
                        onChange={(e) => setBaseUrl(e.target.value)}
                        placeholder="Enter base URL"
                      />
                    </div>
                  )}

                  <div className="border-border/80 bg-card-2/50 space-y-2 rounded-lg border p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <Label className="text-xs font-medium">API Key</Label>
                      <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[10px] font-medium">
                        Encrypted at rest
                      </span>
                    </div>
                    <Input
                      type="password"
                      value={apiKey}
                      onChange={(e) => {
                        setApiKey(e.target.value);
                        setApiKeyEdited(true);
                      }}
                      onFocus={() => {
                        if (!apiKeyEdited && hasStoredApiKey) {
                          setApiKey('');
                          setApiKeyEdited(true);
                        }
                      }}
                      placeholder="Enter API key"
                      autoComplete="off"
                      className="bg-background"
                    />
                    <p className="text-muted-foreground text-[11px]">
                      Stored encrypted on the server and never shown again. Leave
                      blank when editing to keep the current key.
                    </p>
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <Label className="text-xs font-medium">Temperature</Label>
                      <Input
                        type="number"
                        step="0.1"
                        min="0"
                        max="2"
                        value={temperature}
                        onChange={(e) => setTemperature(Number(e.target.value))}
                      />
                      <p className="text-muted-foreground text-[11px]">
                        Creativity (0.0 – 2.0)
                      </p>
                    </div>
                    <div className="space-y-1.5">
                      <Label className="text-xs font-medium">Max Tokens</Label>
                      <Input
                        type="number"
                        min="50"
                        max="4096"
                        value={maxTokens}
                        onChange={(e) => setMaxTokens(Number(e.target.value))}
                      />
                      <p className="text-muted-foreground text-[11px]">
                        Max reply length
                      </p>
                    </div>
                    <div className="space-y-1.5">
                      <Label className="text-xs font-medium">Context Turns</Label>
                      <Input
                        type="number"
                        min="1"
                        max="50"
                        value={contextMsgs}
                        onChange={(e) => setContextMsgs(Number(e.target.value))}
                      />
                      <p className="text-muted-foreground text-[11px]">
                        Recent messages sent
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {section === 'instructions' && (
                <>
                  <div className="space-y-1">
                    <Label>Language Setting</Label>
                    <Input
                      value={language}
                      onChange={(e) => setLanguage(e.target.value)}
                      placeholder="Enter language"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>System Prompt</Label>
                    <Textarea
                      rows={6}
                      value={systemPrompt}
                      onChange={(e) => setSystemPrompt(e.target.value)}
                      placeholder="Enter instructions"
                    />
                  </div>
                </>
              )}

              {section === 'knowledge' && (
                <div className="space-y-2">
                  <p className="text-muted-foreground text-xs">
                    Select agent-specific knowledge documents. Shared workspace documents remain
                    accessible unless marked private.
                  </p>
                  {docs.length === 0 ? (
                    <p className="text-muted-foreground text-xs">No knowledge documents uploaded.</p>
                  ) : (
                    <div className="max-h-52 space-y-1.5 overflow-y-auto">
                      {docs.map((d) => (
                        <label
                          key={d.id}
                          className="border-border flex cursor-pointer items-center gap-2 rounded border px-3 py-2 text-xs"
                        >
                          <input
                            type="checkbox"
                            checked={selectedDocs.includes(d.id)}
                            onChange={() =>
                              setSelectedDocs((prev) =>
                                prev.includes(d.id)
                                  ? prev.filter((x) => x !== d.id)
                                  : [...prev, d.id]
                              )
                            }
                          />
                          <span>{d.title}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {section === 'assignments' && (
                <div className="space-y-3">
                  <div className="space-y-1">
                    <Label>Assigned WhatsApp Numbers</Label>
                    <div className="max-h-32 space-y-1 overflow-y-auto">
                      {waAccounts.map((w) => (
                        <label
                          key={w.id}
                          className="border-border flex cursor-pointer items-center gap-2 rounded border px-2.5 py-1.5 text-xs"
                        >
                          <input
                            type="checkbox"
                            checked={assignedWaIds.includes(w.id)}
                            onChange={() =>
                              setAssignedWaIds((prev) =>
                                prev.includes(w.id)
                                  ? prev.filter((x) => x !== w.id)
                                  : [...prev, w.id]
                              )
                            }
                          />
                          <span>{formatWhatsAppConnectionLabel(w)}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <Label>Assigned Employees</Label>
                    <div className="max-h-32 space-y-1 overflow-y-auto">
                      {members.map((m) => (
                        <label
                          key={m.user_id}
                          className="border-border flex cursor-pointer items-center gap-2 rounded border px-2.5 py-1.5 text-xs"
                        >
                          <input
                            type="checkbox"
                            checked={assignedEmployeeIds.includes(m.user_id)}
                            onChange={() =>
                              setAssignedEmployeeIds((prev) =>
                                prev.includes(m.user_id)
                                  ? prev.filter((x) => x !== m.user_id)
                                  : [...prev, m.user_id]
                              )
                            }
                          />
                          <span>{memberLabel(m)}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <Label>Assigned Department</Label>
                    <Input
                      value={assignedDept}
                      onChange={(e) => setAssignedDept(e.target.value)}
                      placeholder="Enter department"
                    />
                  </div>
                </div>
              )}

              {section === 'automation' && (
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <Label className="text-xs font-medium">Reply Mode</Label>
                    <Select
                      value={replyMode}
                      onValueChange={(v) => setReplyMode(v as MultiAgentReplyMode)}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue>
                          {replyMode === 'disabled'
                            ? 'Disabled (No AI response)'
                            : replyMode === 'test'
                              ? 'Test (Approved numbers only)'
                              : replyMode === 'draft'
                                ? 'Draft Only (Requires employee approval)'
                                : 'Auto Reply (Live eligible messages)'}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="disabled">Disabled (No AI response)</SelectItem>
                        <SelectItem value="test">Test (Approved numbers only)</SelectItem>
                        <SelectItem value="draft">Draft Only (Requires employee approval)</SelectItem>
                        <SelectItem value="live">Auto Reply (Live eligible messages)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {replyMode === 'test' && (
                    <div className="space-y-1">
                      <Label>Approved Test Numbers (comma-separated E.164)</Label>
                      <Input
                        value={testNumbersRaw}
                        onChange={(e) => setTestNumbersRaw(e.target.value)}
                        placeholder="Enter phone number"
                      />
                    </div>
                  )}
                  <div className="flex items-center justify-between">
                    <Label>Enforce Working Hours</Label>
                    <Switch
                      checked={workingHoursEnabled}
                      onCheckedChange={setWorkingHoursEnabled}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>Human Handover Keywords</Label>
                    <Input
                      value={handoverKeywordsRaw}
                      onChange={(e) => setHandoverKeywordsRaw(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label className="text-xs font-medium">Fallback Human Agent</Label>
                    <Select value={handoffAgentId} onValueChange={(v) => v && setHandoffAgentId(v)}>
                      <SelectTrigger className="w-full">
                        <SelectValue>
                          {handoffAgentId === 'none'
                            ? 'Unassigned queue'
                            : (() => {
                                const m = members.find((x) => x.user_id === handoffAgentId);
                                return m ? memberLabel(m) : handoffAgentId;
                              })()}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">Unassigned queue</SelectItem>
                        {members.map((m) => (
                          <SelectItem key={m.user_id} value={m.user_id}>
                            {memberLabel(m)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="border-border space-y-3 rounded-lg border p-3">
                    <div>
                      <p className="text-xs font-semibold">Multi-Mind (Multiple AI Agents on 1 Number)</p>
                      <p className="text-muted-foreground text-[11px]">
                        Link specialist AI agents under this primary agent. Incoming messages automatically switch to the best-matching mind.
                      </p>
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Trigger Keywords for This Mind</Label>
                      <Input
                        value={mindKeywordsRaw}
                        onChange={(e) => setMindKeywordsRaw(e.target.value)}
                        placeholder="Enter keywords"
                        className="placeholder:text-muted-foreground/50"
                      />
                      <p className="text-muted-foreground text-[11px]">
                        Comma-separated words (e.g. dispatch, tracking, invoice, quotation) that activate this agent when linked as a sub-mind.
                      </p>
                    </div>
                    {agents.filter((a) => a.id !== editingId).length > 0 && (
                      <div className="space-y-1.5">
                        <Label className="text-xs">Linked Specialist Minds</Label>
                        <div className="max-h-36 space-y-1.5 overflow-y-auto">
                          {agents
                            .filter((a) => a.id !== editingId)
                            .map((sub) => {
                              const checked = mindAgentIds.includes(sub.id);
                              return (
                                <label
                                  key={sub.id}
                                  className="border-border flex cursor-pointer items-center gap-2 rounded border px-2.5 py-1.5 text-xs"
                                >
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() =>
                                      setMindAgentIds((prev) =>
                                        checked
                                          ? prev.filter((id) => id !== sub.id)
                                          : [...prev, sub.id]
                                      )
                                    }
                                  />
                                  <span className="font-medium">{sub.name}</span>
                                  {sub.department && (
                                    <span className="text-muted-foreground">({sub.department})</span>
                                  )}
                                </label>
                              );
                            })}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {section === 'integrations' && (
                <div className="space-y-2">
                  <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    CRM write actions remain disabled until a real CRM connector is authorized.
                  </p>
                  <div className="max-h-56 space-y-1.5 overflow-y-auto">
                    {crmTools.map((tool) => (
                      <label
                        key={tool.key}
                        className="border-border flex cursor-pointer items-start gap-2 rounded border px-3 py-2 text-xs"
                      >
                        <input
                          type="checkbox"
                          checked={crmFlags[tool.key] === true}
                          onChange={() =>
                            setCrmFlags((prev) => ({
                              ...prev,
                              [tool.key]: !prev[tool.key],
                            }))
                          }
                        />
                        <div>
                          <div className="font-medium">
                            {tool.label} ({tool.access})
                          </div>
                          <div className="text-muted-foreground text-[11px]">
                            {tool.description}
                          </div>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {section === 'test' && (
                <div className="space-y-3">
                  <p className="text-muted-foreground text-xs">
                    Simulation only — testing never sends WhatsApp messages or modifies CRM data.
                  </p>
                  {!editingId ? (
                    <p className="text-xs text-amber-600">
                      Save this agent first to run a live provider simulation.
                    </p>
                  ) : (
                    <>
                      <div className="flex gap-2">
                        <Input
                          value={testMsg}
                          onChange={(e) => setTestMsg(e.target.value)}
                          placeholder="Enter a message"
                        />
                        <Button type="button" disabled={testing} onClick={handleRunTest}>
                          {testing && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                          Simulate
                        </Button>
                      </div>
                      {testResult && (
                        <div className="border-border bg-muted/30 space-y-2 rounded border p-3 text-xs">
                          <div>
                            <strong>Simulated Reply:</strong> {testResult.reply || '(Handover triggered)'}
                          </div>
                          <div>
                            <strong>Handover:</strong> {testResult.handoff ? 'Yes' : 'No'}
                            {testResult.handoverTrigger?.triggered && testResult.handoverTrigger.reason
                              ? ` (${testResult.handoverTrigger.reason})`
                              : ''}{' '}
                            · <strong>Knowledge chunks:</strong> {testResult.referencedKnowledge.length} ·{' '}
                            <strong>Time:</strong> {testResult.responseTimeMs}ms
                            {testResult.usage && ` · Tokens: ${testResult.usage.totalTokens}`}
                          </div>
                          {testResult.executedTools && testResult.executedTools.length > 0 && (
                            <div className="border-border/60 space-y-1 border-t pt-2">
                              <strong>Tools Executed ({testResult.executedTools.length}):</strong>
                              <ul className="space-y-1">
                                {testResult.executedTools.map((et, idx) => (
                                  <li key={`${et.toolName}-${idx}`} className="flex flex-wrap items-center gap-1.5">
                                    <span className="font-mono font-medium">{et.toolName}</span>
                                    <span className="text-muted-foreground">({et.integrationName})</span>
                                    <span
                                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                        et.ok
                                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                          : 'bg-destructive/15 text-destructive'
                                      }`}
                                    >
                                      {et.ok ? 'ok' : et.status}
                                    </span>
                                    <span className="text-muted-foreground">{et.durationMs}ms</span>
                                    {et.error && <span className="text-destructive">{et.error}</span>}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            <div className="bg-background/95 border-border/70 sticky bottom-0 -mx-5 -mb-5 mt-4 flex items-center justify-end gap-2 border-t px-5 py-3 backdrop-blur">
              <Button type="button" variant="outline" onClick={() => setEditorOpen(false)}>
                Close
              </Button>
              {isAdmin && (
                <Button type="button" disabled={saving} onClick={handleSave}>
                  {saving && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                  Save Agent
                </Button>
              )}
            </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
