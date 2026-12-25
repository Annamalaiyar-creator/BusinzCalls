'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Loader2,
  Sparkles,
  CheckCircle2,
  Trash2,
  Eye,
  EyeOff,
  ChevronDown,
  ChevronUp,
  Plus,
  X,
} from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { fetchAccountMembers, memberLabel } from '@/lib/account/members';
import { useTranslations } from 'next-intl';
import { invalidateAiAccountStatus } from '@/lib/ai/account-status-cache';
import { AI_PROVIDER_DEFAULT_MODEL } from '@/lib/ai/defaults';
import { formatWhatsAppConnectionLabel } from '@/lib/whatsapp/connection-label';
import {
  DEFAULT_APPROVED_TEST_NUMBERS,
  normalizeToE164,
} from '@/lib/ai/test-numbers';
import type { AiProvider, AiReplyMode } from '@/lib/ai/types';
import type { AccountMember } from '@/types';

const MASKED_KEY = '••••••••••••••••';

interface ProviderPreset {
  id: string;
  label: string;
  provider: AiProvider;
  baseUrl: string | null;
  models: string[];
}

const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    provider: 'openai',
    baseUrl: null,
    models: [
      'gpt-4o',
      'gpt-4o-mini',
      'gpt-4-turbo',
      'gpt-3.5-turbo',
      'o1',
      'o1-mini',
      'o3-mini',
    ],
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    provider: 'anthropic',
    baseUrl: null,
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    provider: 'openai_compatible',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    models: [
      'gemini-2.0-flash',
      'gemini-2.0-flash-lite',
      'gemini-1.5-pro',
      'gemini-1.5-flash',
    ],
  },
  {
    id: 'groq',
    label: 'Groq (Free Tier)',
    provider: 'openai_compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    models: [
      'openai/gpt-oss-20b',
      'openai/gpt-oss-120b',
      'llama-3.1-8b-instant',
      'meta-llama/llama-4-scout-17b-16e-instruct',
      'qwen/qwen3-32b',
    ],
  },
  {
    id: 'ollama',
    label: 'Ollama (Local Free)',
    provider: 'openai_compatible',
    baseUrl: 'http://localhost:11434/v1',
    models: [
      'llama3.2',
      'qwen2.5:7b',
      'mistral',
      'gemma2',
      'deepseek-r1:8b',
    ],
  },
  {
    id: 'lmstudio',
    label: 'LM Studio (Local Free)',
    provider: 'openai_compatible',
    baseUrl: 'http://localhost:1234/v1',
    models: ['local-model'],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    provider: 'openai_compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'xai',
    label: 'xAI Grok',
    provider: 'openai_compatible',
    baseUrl: 'https://api.x.ai/v1',
    models: ['grok-2', 'grok-2-vision-1212', 'grok-beta'],
  },
  {
    id: 'mistral',
    label: 'Mistral AI',
    provider: 'openai_compatible',
    baseUrl: 'https://api.mistral.ai/v1',
    models: [
      'mistral-large-latest',
      'mistral-small-latest',
      'codestral-latest',
      'pixtral-large-latest',
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    provider: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: [],
  },
  {
    id: 'ollama',
    label: 'Ollama (Local AI)',
    provider: 'openai_compatible',
    baseUrl: 'http://localhost:11434/v1',
    models: ['deepseek-r1:latest', 'llama3.2', 'mistral', 'qwen2.5', 'gemma2'],
  },
  {
    id: 'huggingface',
    label: 'Hugging Face',
    provider: 'openai_compatible',
    baseUrl: 'https://api-inference.huggingface.co/v1',
    models: [],
  },
  {
    id: 'together',
    label: 'Together AI',
    provider: 'openai_compatible',
    baseUrl: 'https://api.together.xyz/v1',
    models: [],
  },
  {
    id: 'cerebras',
    label: 'Cerebras',
    provider: 'openai_compatible',
    baseUrl: 'https://api.cerebras.ai/v1',
    models: ['llama3.1-8b', 'llama3.1-70b'],
  },
  {
    id: 'perplexity',
    label: 'Perplexity',
    provider: 'openai_compatible',
    baseUrl: 'https://api.perplexity.ai',
    models: ['sonar', 'sonar-pro', 'sonar-reasoning', 'sonar-reasoning-pro'],
  },
  {
    id: 'azure',
    label: 'Azure OpenAI',
    provider: 'openai_compatible',
    baseUrl: '',
    models: ['gpt-4o', 'gpt-4', 'gpt-35-turbo'],
  },
  {
    id: 'nvidia',
    label: 'NVIDIA',
    provider: 'openai_compatible',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    models: [],
  },
  {
    id: 'fireworks',
    label: 'Fireworks AI',
    provider: 'openai_compatible',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    models: [],
  },
  {
    id: 'bedrock',
    label: 'Amazon Bedrock',
    provider: 'openai_compatible',
    baseUrl: '',
    models: [
      'anthropic.claude-3-5-sonnet-20241022-v2:0',
      'meta.llama3-1-70b-instruct-v1:0',
    ],
  },
  {
    id: 'custom',
    label: 'Custom API',
    provider: 'openai_compatible',
    baseUrl: '',
    models: [],
  },
];

function presetFor(provider: AiProvider, baseUrl: string | null): string {
  const found = PROVIDER_PRESETS.find(
    (p) =>
      p.provider === provider &&
      (p.baseUrl === null
        ? baseUrl === null || baseUrl === ''
        : p.baseUrl === (baseUrl ?? '').trim())
  );
  return found ? found.id : 'custom';
}

export function AiConfig() {
  const { accountId, accountRole, profileLoading } = useAuth();
  const canEdit = accountRole ? canEditSettings(accountRole) : false;
  const t = useTranslations('Settings.aiConfig');

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [configured, setConfigured] = useState(false);
  const [presetId, setPresetId] = useState('openai');
  const [models, setModels] = useState<string[]>([]);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [connResult, setConnResult] = useState<{
    ok: boolean;
    model?: string;
    responseTime?: number;
    error?: string;
  } | null>(null);
  const [provider, setProvider] = useState<AiProvider>('openai');
  const [model, setModel] = useState(AI_PROVIDER_DEFAULT_MODEL.openai);
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [keyEdited, setKeyEdited] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [hasStoredKey, setHasStoredKey] = useState(false);
  const [embeddingsKey, setEmbeddingsKey] = useState('');
  const [embeddingsKeyEdited, setEmbeddingsKeyEdited] = useState(false);
  const [hasStoredEmbeddingsKey, setHasStoredEmbeddingsKey] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [isActive, setIsActive] = useState(false);
  const [replyMode, setReplyMode] = useState<AiReplyMode>('disabled');
  const [approvedTestNumbers, setApprovedTestNumbers] = useState<string[]>([
    ...DEFAULT_APPROVED_TEST_NUMBERS,
  ]);
  const [newTestNumber, setNewTestNumber] = useState('');
  const [maxPerConversation, setMaxPerConversation] = useState(3);
  const [autoResumeMinutes, setAutoResumeMinutes] = useState<string>('manual');
  const [customResumeMinutes, setCustomResumeMinutes] = useState<number>(45);
  const autoReplyEnabled = replyMode !== 'disabled';
  const [handoffAgentId, setHandoffAgentId] = useState('');
  const [members, setMembers] = useState<AccountMember[]>([]);
  const [waAccounts, setWaAccounts] = useState<
    Array<{
      id: string;
      display_name: string | null;
      display_phone_number: string | null;
      phone_number_id: string;
    }>
  >([]);
  const [selectedWaConfigId, setSelectedWaConfigId] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      return sp.get('whatsapp_config_id') || 'default';
    }
    return 'default';
  });

  const loadedAccountIdRef = useRef<string | null>(null);

  const currentPreset =
    PROVIDER_PRESETS.find((p) => p.id === presetId) ?? PROVIDER_PRESETS[0];

  const fetchConfig = useCallback(
    async (waConfigId: string = selectedWaConfigId) => {
      setLoading(true);
      try {
        const qs =
          waConfigId && waConfigId !== 'default'
            ? `?whatsapp_config_id=${encodeURIComponent(waConfigId)}`
            : '';
        const res = await fetch(`/api/ai/config${qs}`);
        const data = await res.json();
      if (!res.ok) {
        toast.error(data.error ?? t('loadFailed'));
        return;
      }
      if (data.configured) {
        setConfigured(true);
        setProvider(data.provider);
        setModel(data.model);
        setBaseUrl(data.base_url ?? '');
        setSystemPrompt(data.system_prompt ?? '');
        setIsActive(data.is_active);
        const loadedMode: AiReplyMode =
          data.reply_mode === 'test' ||
          data.reply_mode === 'live' ||
          data.reply_mode === 'disabled'
            ? data.reply_mode
            : data.auto_reply_enabled
              ? 'live'
              : 'disabled';
        setReplyMode(loadedMode);
        setApprovedTestNumbers(
          Array.isArray(data.approved_test_numbers)
            ? data.approved_test_numbers
            : [...DEFAULT_APPROVED_TEST_NUMBERS]
        );
        setMaxPerConversation(data.auto_reply_max_per_conversation ?? 3);
        const arm = data.auto_resume_minutes;
        if (arm === null || arm === undefined) {
          setAutoResumeMinutes('manual');
        } else if (['15', '30', '60', '240', '1440'].includes(String(arm))) {
          setAutoResumeMinutes(String(arm));
        } else {
          setAutoResumeMinutes('custom');
          setCustomResumeMinutes(Number(arm) || 45);
        }
        setHandoffAgentId(data.handoff_agent_id ?? '');
        setHasStoredKey(Boolean(data.has_key));
        setApiKey(data.has_key ? MASKED_KEY : '');
        setKeyEdited(false);
        setHasStoredEmbeddingsKey(Boolean(data.has_embeddings_key));
        setEmbeddingsKey(data.has_embeddings_key ? MASKED_KEY : '');
        setEmbeddingsKeyEdited(false);
        const pid = presetFor(data.provider, data.base_url);
        setPresetId(pid);
        setModels(PROVIDER_PRESETS.find((p) => p.id === pid)?.models ?? []);
      } else {
        setConfigured(false);
        setReplyMode('disabled');
        setApprovedTestNumbers([]);
      }
    } catch {
      toast.error(t('loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [selectedWaConfigId, t]);

  useEffect(() => {
    if (!accountId || loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    const hasExplicitWaParam =
      typeof window !== 'undefined' &&
      Boolean(new URLSearchParams(window.location.search).get('whatsapp_config_id'));

    void fetchAccountMembers().then(setMembers);
    fetch('/api/whatsapp/accounts', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const list = Array.isArray(data?.accounts) ? data.accounts : [];
        setWaAccounts(list);
        if (!hasExplicitWaParam && list.length === 1) {
          const onlyId = list[0].id as string;
          setSelectedWaConfigId(onlyId);
          void fetchConfig(onlyId);
        } else {
          void fetchConfig(selectedWaConfigId);
        }
      })
      .catch(() => {
        void fetchConfig(selectedWaConfigId);
      });
  }, [accountId, fetchConfig, selectedWaConfigId]);

  const handlePresetChange = (id: string) => {
    const p = PROVIDER_PRESETS.find((x) => x.id === id);
    if (!p) return;
    setPresetId(id);
    setProvider(p.provider);
    setBaseUrl(p.baseUrl ?? '');
    const isDefaultModel =
      model === AI_PROVIDER_DEFAULT_MODEL.openai ||
      model === AI_PROVIDER_DEFAULT_MODEL.anthropic ||
      model === AI_PROVIDER_DEFAULT_MODEL.openai_compatible ||
      model.trim() === '';
    if (isDefaultModel && p.models.length) setModel(p.models[0]);
    setModels(p.models);
  };

  const handleRefreshModels = useCallback(async () => {
    setRefreshingModels(true);
    try {
      const res = await fetch('/api/ai/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: presetId,
          base_url: baseUrl.trim() || null,
          api_key: keyEdited ? apiKey.trim() : undefined,
        }),
      });
      const data = await res.json();
      if (res.ok && Array.isArray(data.models) && data.models.length > 0) {
        setModels(data.models);
        if (!data.models.includes(model) && data.models.length > 0) {
          setModel(data.models[0]);
        }
        toast.success(`Loaded ${data.models.length} model(s)`);
      } else {
        toast.error(data.error ?? 'No models found');
      }
    } catch {
      toast.error('Failed to fetch models');
    } finally {
      setRefreshingModels(false);
    }
  }, [presetId, baseUrl, keyEdited, apiKey, model]);

  const isLocalEndpoint =
    provider === 'openai_compatible' &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(baseUrl.trim());
  const keyPayload = () =>
    keyEdited
      ? apiKey.trim() || (isLocalEndpoint ? 'local-free' : '')
      : !configured && isLocalEndpoint
        ? 'local-free'
        : undefined;
  const handleTestConnection = useCallback(async () => {
    setTestingConn(true);
    setConnResult(null);
    const start = Date.now();
    try {
      const res = await fetch('/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          model: model.trim(),
          base_url: provider === 'openai_compatible' ? baseUrl.trim() : null,
          api_key: keyPayload(),
        }),
      });
      const elapsed = Date.now() - start;
      const data = await res.json();
      setConnResult({
        ok: res.ok,
        model: model.trim(),
        responseTime: elapsed,
        error: res.ok ? undefined : (data.error ?? 'Connection failed'),
      });
      if (res.ok) toast.success('Connection successful');
      else toast.error(data.error ?? 'Connection failed');
    } catch (err) {
      const elapsed = Date.now() - start;
      setConnResult({
        ok: false,
        model: model.trim(),
        responseTime: elapsed,
        error: 'Network error',
      });
      toast.error('Network error');
    } finally {
      setTestingConn(false);
    }
  }, [provider, model, baseUrl, keyPayload]);

  const embeddingsKeyPayload = () =>
    embeddingsKeyEdited ? embeddingsKey.trim() || null : undefined;

  const buildBody = () => ({
    provider,
    model: model.trim(),
    base_url: provider === 'openai_compatible' ? baseUrl.trim() : null,
    api_key: keyPayload(),
    embeddings_api_key: embeddingsKeyPayload(),
    system_prompt: systemPrompt.trim() || null,
    is_active: isActive,
    auto_reply_enabled: autoReplyEnabled,
    reply_mode: replyMode,
    approved_test_numbers: approvedTestNumbers,
    auto_reply_max_per_conversation: maxPerConversation,
    auto_resume_minutes:
      autoResumeMinutes === 'manual'
        ? null
        : autoResumeMinutes === 'custom'
          ? Math.max(1, customResumeMinutes)
          : Number(autoResumeMinutes),
    handoff_agent_id: handoffAgentId || null,
    whatsapp_config_id:
      selectedWaConfigId && selectedWaConfigId !== 'default'
        ? selectedWaConfigId
        : null,
  });

  const handleTest = async () => {
    setTesting(true);
    try {
      const res = await fetch('/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          model: model.trim(),
          base_url: provider === 'openai_compatible' ? baseUrl.trim() : null,
          api_key: keyPayload(),
        }),
      });
      const data = await res.json();
      if (res.ok) toast.success(t('testSuccess'));
      else toast.error(data.error ?? t('testRejected'));
    } catch {
      toast.error(t('testNetworkError'));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (!model.trim()) {
      toast.error(t('missingModel'));
      return;
    }
    if (provider === 'openai_compatible' && !baseUrl.trim()) {
      toast.error(t('missingBaseUrl'));
      return;
    }
    if (!configured && !keyEdited && selectedWaConfigId === 'default' && !isLocalEndpoint) {
      toast.error(t('missingApiKey'));
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildBody()),
      });
      const data = await res.json();
      if (res.ok) {
        invalidateAiAccountStatus();
        toast.success(t('saveSuccess'));
        await fetchConfig(selectedWaConfigId);
      } else {
        toast.error(data.error ?? t('saveFailed'));
      }
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    setRemoving(true);
    try {
      const res = await fetch('/api/ai/config', { method: 'DELETE' });
      if (res.ok) {
        invalidateAiAccountStatus();
        toast.success(t('removeSuccess'));
        setConfigured(false);
        setBaseUrl('');
        setHasStoredKey(false);
        setApiKey('');
        setKeyEdited(false);
        setHasStoredEmbeddingsKey(false);
        setEmbeddingsKey('');
        setEmbeddingsKeyEdited(false);
        setIsActive(false);
        setReplyMode('disabled');
        setSystemPrompt('');
        setHandoffAgentId('');
        setPresetId('openai');
        setProvider('openai');
        setModel(AI_PROVIDER_DEFAULT_MODEL.openai);
      } else {
        const data = await res.json();
        toast.error(data.error ?? t('removeFailed'));
      }
    } catch {
      toast.error(t('removeFailed'));
    } finally {
      setRemoving(false);
    }
  };

  if (loading || profileLoading) {
    return (
      <div className="text-muted-foreground flex items-center justify-center py-16">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t('loading')}
      </div>
    );
  }

  const disabled = !canEdit || saving;
  const isCompatible = provider === 'openai_compatible';

  return (
    <div className="space-y-4">
      {waAccounts.length > 0 && (
        <Card>
          <CardContent className="flex flex-col gap-2 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Label className="text-sm font-medium">WhatsApp Connection Scope</Label>
              <p className="text-muted-foreground text-xs">
                Configure workspace defaults or override AI reply mode and test numbers per WhatsApp number.
              </p>
            </div>
            <select
              value={selectedWaConfigId}
              onChange={(e) => {
                const next = e.target.value;
                setSelectedWaConfigId(next);
                void fetchConfig(next);
              }}
              className="border-border bg-background text-foreground h-9 rounded-md border px-3 text-sm"
            >
              <option value="default">
                Workspace Default AI Config (Shared Fallback)
              </option>
              {waAccounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {formatWhatsAppConnectionLabel(acc)}
                </option>
              ))}
            </select>
          </CardContent>
        </Card>
      )}

      {/* Provider picker */}
      <Card className="border-border/80 shadow-xs">
        <CardHeader className="pb-4">
          <CardTitle className="flex items-center gap-2 text-base font-semibold">
            <Sparkles className="text-primary h-4 w-4" /> Provider &amp; Model
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Provider</Label>
              <Select
                value={presetId}
                onValueChange={(v) => {
                  if (v) handlePresetChange(v);
                }}
                disabled={disabled}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Select provider">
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
              <div className="flex items-center justify-between">
                <Label className="text-xs font-medium">Model</Label>
                <button
                  type="button"
                  onClick={handleRefreshModels}
                  disabled={disabled || refreshingModels}
                  className="text-primary hover:underline inline-flex items-center gap-1 text-[11px] font-medium disabled:opacity-50"
                >
                  {refreshingModels && (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  )}
                  Refresh models
                </button>
              </div>
              <Select
                value={models.includes(model) ? model : '__custom__'}
                onValueChange={(v) => {
                  if (!v) return;
                  if (v === '__custom__') {
                    setModel('');
                  } else {
                    setModel(v);
                  }
                }}
                disabled={disabled}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Select a model">
                    {models.includes(model) ? model : 'Custom…'}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {models.map((m) => (
                    <SelectItem key={m} value={m}>
                      {m}
                    </SelectItem>
                  ))}
                  <SelectItem value="__custom__">Custom…</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {(!models.includes(model) || model === '' || isCompatible) && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {(!models.includes(model) || model === '') && (
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium">Custom Model ID</Label>
                  <Input
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder="e.g. gpt-4o-mini"
                    disabled={disabled}
                  />
                </div>
              )}
              {isCompatible && (
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium">Base URL</Label>
                  <Input
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="https://api.example.com/v1"
                    disabled={disabled}
                    autoComplete="off"
                  />
                </div>
              )}
            </div>
          )}

          <div className="border-border/80 bg-card-2/50 space-y-2 rounded-lg border p-3.5">
            <div className="flex items-center justify-between gap-2">
              <Label className="text-xs font-medium">API key</Label>
              <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[10px] font-medium">
                Encrypted at rest
              </span>
            </div>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Input
                  type={showKey ? 'text' : 'password'}
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    setKeyEdited(true);
                  }}
                  onFocus={() => {
                    if (!keyEdited && hasStoredKey) {
                      setApiKey('');
                      setKeyEdited(true);
                    }
                  }}
                  placeholder="sk-..."
                  disabled={disabled}
                  autoComplete="off"
                  className="bg-background pr-9"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((s) => !s)}
                  className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2.5 -translate-y-1/2"
                  tabIndex={-1}
                >
                  {showKey ? (
                    <EyeOff className="h-4 w-4" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                </button>
              </div>
              <Button
                variant="outline"
                onClick={handleTest}
                disabled={disabled || testing}
                className="bg-background"
              >
                {testing ? (
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                ) : (
                  <CheckCircle2 className="mr-1.5 h-4 w-4" />
                )}
                Verify Key
              </Button>
            </div>
          </div>

          <div className="border-border/80 bg-card-2/50 flex items-center justify-between gap-4 rounded-lg border px-3.5 py-3">
            <div>
              <p className="text-foreground text-sm font-medium">
                Enable assistant
              </p>
              <p className="text-muted-foreground text-xs">
                Turn on AI-drafted replies and auto-reply.
              </p>
            </div>
            <Switch
              checked={isActive}
              onCheckedChange={setIsActive}
              disabled={disabled}
            />
          </div>

          <div className="space-y-2">
            <Button
              variant="outline"
              onClick={handleTestConnection}
              disabled={disabled || testingConn}
              className="w-full"
            >
              {testingConn ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <CheckCircle2 className="mr-2 h-4 w-4" />
              )}
              Test Connection
            </Button>
            {connResult && (
              <div
                className={`rounded-md border p-3 text-xs ${connResult.ok ? 'border-green-500/30 bg-green-500/5' : 'border-red-500/30 bg-red-500/5'}`}
              >
                <div className="flex items-center gap-2 font-medium">
                  {connResult.ok ? (
                    <CheckCircle2 className="text-status-good h-3.5 w-3.5" />
                  ) : (
                    <span className="text-status-critical">✕</span>
                  )}
                  {connResult.ok ? 'Connected' : 'Failed'}
                </div>
                {connResult.model && (
                  <div className="text-muted-foreground mt-1">
                    Model: {connResult.model}
                  </div>
                )}
                {connResult.responseTime !== undefined && (
                  <div className="text-muted-foreground">
                    Response time: {connResult.responseTime} ms
                  </div>
                )}
                {connResult.error && (
                  <div className="text-status-critical mt-1">
                    {connResult.error}
                  </div>
                )}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Advanced (collapsible) */}
      <Card>
        <CardHeader
          className="cursor-pointer pb-3 select-none"
          onClick={() => setShowAdvanced((s) => !s)}
        >
          <CardTitle className="flex items-center justify-between text-base">
            <span>Advanced</span>
            {showAdvanced ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </CardTitle>
        </CardHeader>
        {showAdvanced && (
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <Label>System prompt</Label>
              <Textarea
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                placeholder="Describe your business, tone, and rules…"
                rows={4}
                disabled={disabled}
              />
            </div>
            <div className="space-y-1.5">
              <Label>Handoff to</Label>
              <select
                value={handoffAgentId || ''}
                onChange={(e) => setHandoffAgentId(e.target.value)}
                disabled={disabled || !autoReplyEnabled}
                className="border-border bg-background w-full rounded-md border px-3 py-2 text-sm"
              >
                <option value="">Shared queue</option>
                {members.map((m) => (
                  <option key={m.user_id} value={m.user_id}>
                    {memberLabel(m)}
                  </option>
                ))}
              </select>
            </div>
            <div className="border-border space-y-3 rounded-md border p-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-foreground text-sm font-medium">
                    AI Reply Mode
                  </p>
                  <p className="text-muted-foreground text-xs">
                    {replyMode === 'disabled'
                      ? 'Manual AI-assisted drafts only.'
                      : replyMode === 'test'
                        ? 'Automatic replies only to approved test numbers.'
                        : 'Automatic replies to eligible customer conversations.'}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Select
                    value={replyMode}
                    onValueChange={(v) => setReplyMode(v as AiReplyMode)}
                    disabled={disabled || !isActive}
                  >
                    <SelectTrigger className="w-40" aria-label="AI Reply Mode">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="disabled">Disabled</SelectItem>
                      <SelectItem value="test">Test Mode</SelectItem>
                      <SelectItem value="live" disabled={!canEdit}>
                        Live Mode
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  <Input
                    type="number"
                    min={1}
                    max={20}
                    value={maxPerConversation}
                    onChange={(e) =>
                      setMaxPerConversation(
                        Math.min(20, Math.max(1, Number(e.target.value) || 1))
                      )
                    }
                    disabled={disabled || !autoReplyEnabled}
                    className="w-16"
                    title="Max auto-replies per conversation"
                  />
                </div>
              </div>

              <div className="border-border flex flex-col gap-2 border-t pt-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="space-y-0.5">
                  <Label className="text-xs font-medium">
                    Automatic AI Resume After Human Takeover
                  </Label>
                  <p className="text-muted-foreground text-xs">
                    Inactivity window after a human reply before AI resumes on new incoming messages.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Select
                    value={autoResumeMinutes}
                    onValueChange={(v) => setAutoResumeMinutes(v ?? 'manual')}
                    disabled={disabled}
                  >
                    <SelectTrigger className="w-44">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="15">15 minutes</SelectItem>
                      <SelectItem value="30">30 minutes</SelectItem>
                      <SelectItem value="60">1 hour</SelectItem>
                      <SelectItem value="240">4 hours</SelectItem>
                      <SelectItem value="1440">24 hours</SelectItem>
                      <SelectItem value="manual">Manual resume only</SelectItem>
                      <SelectItem value="custom">Custom duration</SelectItem>
                    </SelectContent>
                  </Select>
                  {autoResumeMinutes === 'custom' && (
                    <Input
                      type="number"
                      min={1}
                      max={10080}
                      value={customResumeMinutes}
                      onChange={(e) =>
                        setCustomResumeMinutes(
                          Math.max(1, Number(e.target.value) || 1)
                        )
                      }
                      disabled={disabled}
                      className="w-20"
                      title="Custom inactivity minutes"
                    />
                  )}
                </div>
              </div>

              {replyMode === 'test' && (
                <div className="border-border space-y-2 border-t pt-3">
                  <Label className="text-xs">
                    Approved Test Numbers (E.164)
                  </Label>
                  <div className="flex gap-2">
                    <Input
                      value={newTestNumber}
                      onChange={(e) => setNewTestNumber(e.target.value)}
                      placeholder="+91 70929 96057"
                      disabled={disabled}
                      className="h-8 text-xs"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={disabled || !newTestNumber.trim()}
                      onClick={() => {
                        const normalized = normalizeToE164(newTestNumber);
                        if (!normalized) {
                          toast.error('Enter a valid E.164 phone number (e.g. +91 70929 96057).');
                          return;
                        }
                        if (!approvedTestNumbers.includes(normalized)) {
                          setApprovedTestNumbers([...approvedTestNumbers, normalized]);
                        }
                        setNewTestNumber('');
                      }}
                    >
                      <Plus className="mr-1 h-3.5 w-3.5" />
                      Add
                    </Button>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {approvedTestNumbers.map((num) => (
                      <span
                        key={num}
                        className="bg-muted text-foreground inline-flex items-center gap-1 rounded px-2 py-0.5 font-mono text-xs"
                      >
                        {num}
                        {canEdit && (
                          <button
                            type="button"
                            onClick={() =>
                              setApprovedTestNumbers(
                                approvedTestNumbers.filter((n) => n !== num)
                              )
                            }
                            aria-label={`Remove ${num}`}
                            className="text-muted-foreground hover:text-foreground"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div className="space-y-1.5">
              <Label>Embeddings key (optional)</Label>
              <Input
                type="password"
                value={embeddingsKey}
                onChange={(e) => {
                  setEmbeddingsKey(e.target.value);
                  setEmbeddingsKeyEdited(true);
                }}
                onFocus={() => {
                  if (!embeddingsKeyEdited && hasStoredEmbeddingsKey) {
                    setEmbeddingsKey('');
                    setEmbeddingsKeyEdited(true);
                  }
                }}
                placeholder="sk-... (OpenAI)"
                disabled={disabled}
                autoComplete="off"
              />
            </div>
          </CardContent>
        )}
      </Card>

      <div className="flex items-center justify-between">
        {configured ? (
          <Button
            variant="ghost"
            onClick={handleRemove}
            disabled={!canEdit || removing}
            className="text-destructive hover:text-destructive"
          >
            {removing ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Trash2 className="mr-2 h-4 w-4" />
            )}
            Remove
          </Button>
        ) : (
          <span />
        )}
        <Button onClick={handleSave} disabled={disabled}>
          {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Save
        </Button>
      </div>
    </div>
  );
}
