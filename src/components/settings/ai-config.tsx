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
  Check,
  Cloud,
  KeyRound,
  Server,
  Zap,
  Bot,
  BookOpen,
  FlaskConical,
  MessageSquare,
  Power,
  Radio,
  Save,
  Timer,
  Users,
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
      'gpt-5.4-mini',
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
      'gemini-2.5-flash-lite',
      'gemini-3.8-flash',
      'gemini-4-hydrogen',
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

const FEATURED_PROVIDER_IDS = ['groq', 'ollama', 'lmstudio', 'openai', 'anthropic', 'gemini'];

const PROVIDER_TILE_META: Record<string, { badge: 'Free' | 'Local' | 'Paid'; desc: string }> = {
  groq: { badge: 'Free', desc: 'Fast free-tier cloud models' },
  ollama: { badge: 'Local', desc: 'Run models on this machine' },
  lmstudio: { badge: 'Local', desc: 'Local desktop model server' },
  openai: { badge: 'Paid', desc: 'GPT models by OpenAI' },
  anthropic: { badge: 'Paid', desc: 'Claude models' },
  gemini: { badge: 'Free', desc: 'Google Gemini, free tier' },
};

function normalizeBaseUrl(url: string | null | undefined): string {
  return (url ?? '').trim().replace(/\/+$/, '');
}

function presetFor(provider: AiProvider, baseUrl: string | null): string {
  const normalized = normalizeBaseUrl(baseUrl);
  const found = PROVIDER_PRESETS.find(
    (p) =>
      p.provider === provider &&
      (p.baseUrl === null
        ? normalized === ''
        : normalizeBaseUrl(p.baseUrl) === normalized)
  );
  return found ? found.id : 'custom';
}

export function AiConfig() {
  const { accountId, accountRole, profileLoading } = useAuth();
  const canEdit = accountRole ? canEditSettings(accountRole) : false;
  const t = useTranslations('Settings.aiConfig');

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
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
        setConnResult(null);
      } else {
        setConfigured(false);
        setProvider('openai');
        setModel(AI_PROVIDER_DEFAULT_MODEL.openai);
        setBaseUrl('');
        setPresetId('openai');
        setModels(PROVIDER_PRESETS.find((p) => p.id === 'openai')?.models ?? []);
        setApiKey('');
        setHasStoredKey(false);
        setKeyEdited(false);
        setHasStoredEmbeddingsKey(false);
        setEmbeddingsKey('');
        setEmbeddingsKeyEdited(false);
        setSystemPrompt('');
        setIsActive(false);
        setReplyMode('disabled');
        setApprovedTestNumbers([]);
        setConnResult(null);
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
    const nextBaseUrl = p.baseUrl ?? '';
    const endpointChanged =
      p.provider !== provider ||
      normalizeBaseUrl(nextBaseUrl) !== normalizeBaseUrl(baseUrl);
    const nextIsLocal =
      p.provider === 'openai_compatible' &&
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(nextBaseUrl.trim());

    setPresetId(id);
    setProvider(p.provider);
    setBaseUrl(nextBaseUrl);
    setConnResult(null);

    if (p.models.length === 0) {
      setModel('');
    } else {
      const isDefaultModel =
        model === AI_PROVIDER_DEFAULT_MODEL.openai ||
        model === AI_PROVIDER_DEFAULT_MODEL.anthropic ||
        model === AI_PROVIDER_DEFAULT_MODEL.openai_compatible ||
        model.trim() === '';
      if (isDefaultModel || !p.models.includes(model)) {
        setModel(p.models[0]);
      }
    }
    setModels(p.models);

    if (endpointChanged) {
      setHasStoredKey(false);
      setApiKey(nextIsLocal ? 'local-free' : '');
      setKeyEdited(nextIsLocal);
    }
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
  const keyPayload = useCallback(
    () =>
      keyEdited
        ? apiKey.trim() || (isLocalEndpoint ? 'local-free' : '')
        : !configured && isLocalEndpoint
          ? 'local-free'
          : undefined,
    [keyEdited, apiKey, isLocalEndpoint, configured]
  );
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
        error: res.ok ? undefined : (data.error ?? t('testRejected')),
      });
      if (res.ok) toast.success(t('testSuccess'));
      else toast.error(data.error ?? t('testRejected'));
    } catch {
      const elapsed = Date.now() - start;
      setConnResult({
        ok: false,
        model: model.trim(),
        responseTime: elapsed,
        error: t('testNetworkError'),
      });
      toast.error(t('testNetworkError'));
    } finally {
      setTestingConn(false);
    }
  }, [provider, model, baseUrl, keyPayload, t]);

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

      {/* Provider picker — redesigned */}
      <Card className="border-border/80 overflow-hidden shadow-xs">
        <CardHeader className="border-border/60 bg-muted/30 border-b pb-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <CardTitle className="flex items-center gap-2 text-base font-semibold">
              <Sparkles className="text-primary h-4 w-4" /> Provider &amp; Model
            </CardTitle>
            <div
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${
                configured
                  ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                  : 'bg-amber-500/10 text-amber-700 dark:text-amber-400'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${configured ? 'bg-emerald-500' : 'bg-amber-500'}`}
              />
              {configured ? 'Configured' : 'Not configured'}
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-6 pt-5">
          {/* Step 1 — Provider tiles */}
          <div className="space-y-2.5">
            <div className="flex items-center gap-2">
              <span className="bg-primary text-primary-foreground flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-semibold">
                1
              </span>
              <Label className="text-sm font-medium">Choose a provider</Label>
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {FEATURED_PROVIDER_IDS.map((pid) => {
                const p = PROVIDER_PRESETS.find((x) => x.id === pid);
                if (!p) return null;
                const meta = PROVIDER_TILE_META[pid];
                const selected = presetId === pid;
                const Icon = meta?.badge === 'Local' ? Server : meta?.badge === 'Free' ? Zap : Cloud;
                return (
                  <button
                    key={pid}
                    type="button"
                    disabled={disabled}
                    onClick={() => handlePresetChange(pid)}
                    className={`relative flex items-start gap-3 rounded-lg border p-3 text-left transition-colors disabled:opacity-60 ${
                      selected
                        ? 'border-primary bg-primary/5 ring-primary/20 ring-2'
                        : 'border-border hover:border-primary/40 hover:bg-muted/40'
                    }`}
                  >
                    <div
                      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md ${
                        selected ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium">
                          {p.label.replace(/\s*\((Free Tier|Local Free)\)/, '')}
                        </span>
                        {meta && (
                          <span
                            className={`rounded px-1.5 py-0.5 text-[9px] font-semibold tracking-wide uppercase ${
                              meta.badge === 'Free'
                                ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                                : meta.badge === 'Local'
                                  ? 'bg-blue-500/10 text-blue-700 dark:text-blue-400'
                                  : 'bg-muted text-muted-foreground'
                            }`}
                          >
                            {meta.badge}
                          </span>
                        )}
                      </div>
                      <p className="text-muted-foreground mt-0.5 truncate text-xs">
                        {meta?.desc ?? ''}
                      </p>
                    </div>
                    {selected && (
                      <Check className="text-primary absolute top-2.5 right-2.5 h-4 w-4" />
                    )}
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-2 pt-1">
              <span className="text-muted-foreground text-xs">More providers:</span>
              <Select
                value={FEATURED_PROVIDER_IDS.includes(presetId) ? '' : presetId}
                onValueChange={(v) => {
                  if (v) handlePresetChange(v);
                }}
                disabled={disabled}
              >
                <SelectTrigger className="h-8 w-56 text-xs">
                  <SelectValue placeholder="Select provider">
                    {FEATURED_PROVIDER_IDS.includes(presetId)
                      ? 'DeepSeek, Mistral, Custom API…'
                      : (PROVIDER_PRESETS.find((p) => p.id === presetId)?.label ?? presetId)}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {PROVIDER_PRESETS.filter((p) => !FEATURED_PROVIDER_IDS.includes(p.id)).map(
                    (p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.label}
                      </SelectItem>
                    )
                  )}
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* Step 2 — Model */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="bg-primary text-primary-foreground flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-semibold">
                  2
                </span>
                <Label className="text-sm font-medium">Pick a model</Label>
              </div>
              <button
                type="button"
                onClick={handleRefreshModels}
                disabled={disabled || refreshingModels}
                className="text-primary inline-flex items-center gap-1 text-xs font-medium hover:underline disabled:opacity-50"
              >
                {refreshingModels && <Loader2 className="h-3 w-3 animate-spin" />}
                Refresh list
              </button>
            </div>
            {models.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {models.map((m) => {
                  const active = model === m;
                  return (
                    <button
                      key={m}
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        setModel(m);
                        setConnResult(null);
                      }}
                      className={`rounded-md border px-2.5 py-1 font-mono text-xs transition-colors ${
                        active
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-border bg-background hover:border-primary/40'
                      }`}
                    >
                      {m}
                    </button>
                  );
                })}
              </div>
            )}
            <Input
              value={model}
              onChange={(e) => {
                setModel(e.target.value);
                setConnResult(null);
              }}
              placeholder="Enter model ID"
              disabled={disabled}
              className="font-mono text-sm"
            />
            <p className="text-muted-foreground text-[11px]">
              Tip: enter several models separated by commas — if one hits its limit, the next is used automatically.
            </p>
          </div>

          {/* Step 3 — Connection */}
          <div className="space-y-2.5">
            <div className="flex items-center gap-2">
              <span className="bg-primary text-primary-foreground flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-semibold">
                3
              </span>
              <Label className="text-sm font-medium">Connect</Label>
            </div>

            {isCompatible && (
              <div className="space-y-1.5">
                <Label className="text-muted-foreground text-xs">Endpoint (Base URL)</Label>
                <Input
                  value={baseUrl}
                  onChange={(e) => {
                    setBaseUrl(e.target.value);
                    setConnResult(null);
                  }}
                  placeholder="Enter base URL"
                  disabled={disabled}
                  autoComplete="off"
                  className="font-mono text-sm"
                />
              </div>
            )}

            {isLocalEndpoint ? (
              <div className="flex items-start gap-2.5 rounded-lg border border-blue-500/30 bg-blue-500/5 p-3 text-xs">
                <Server className="mt-0.5 h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
                <div>
                  <p className="font-medium text-blue-800 dark:text-blue-300">
                    Local model — no API key needed
                  </p>
                  <p className="text-muted-foreground mt-0.5">
                    Make sure the local server is running on this machine (e.g. <code>ollama serve</code>) and the model is pulled.
                  </p>
                </div>
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label className="text-muted-foreground flex items-center gap-1.5 text-xs">
                    <KeyRound className="h-3.5 w-3.5" /> API key
                  </Label>
                  <span className="text-muted-foreground text-[10px]">Encrypted at rest</span>
                </div>
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <Input
                      type={showKey ? 'text' : 'password'}
                      value={apiKey}
                      onChange={(e) => {
                        setApiKey(e.target.value);
                        setKeyEdited(true);
                        setConnResult(null);
                      }}
                      onFocus={() => {
                        if (!keyEdited && hasStoredKey) {
                          setApiKey('');
                          setKeyEdited(true);
                        }
                      }}
                      placeholder="Enter API key"
                      disabled={disabled}
                      autoComplete="off"
                      className="pr-9 font-mono text-sm"
                    />
                    <button
                      type="button"
                      onClick={() => setShowKey((s) => !s)}
                      className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2.5 -translate-y-1/2"
                      tabIndex={-1}
                    >
                      {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                  <Button variant="outline" onClick={handleTestConnection} disabled={disabled || testingConn}>
                    {testingConn ? (
                      <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                    ) : (
                      <CheckCircle2 className="mr-1.5 h-4 w-4" />
                    )}
                    Verify
                  </Button>
                </div>
                {presetId === 'groq' && (
                  <p className="text-muted-foreground text-[11px]">
                    Get a free key at console.groq.com → API Keys.
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Footer — enable + test */}
          <div className="border-border/60 bg-muted/20 -mx-6 -mb-6 flex flex-col gap-3 border-t px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3">
              <Switch checked={isActive} onCheckedChange={setIsActive} disabled={disabled} />
              <div>
                <p className="text-sm font-medium">Enable assistant</p>
                <p className="text-muted-foreground text-xs">AI drafts and auto-replies in Inbox</p>
              </div>
            </div>
            <Button
              variant="outline"
              onClick={handleTestConnection}
              disabled={disabled || testingConn}
            >
              {testingConn ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Zap className="mr-2 h-4 w-4" />
              )}
              Test connection
            </Button>
          </div>

          {connResult && (
            <div
              className={`mt-6 flex items-start gap-2 rounded-md border p-3 text-xs ${
                connResult.ok ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-red-500/30 bg-red-500/5'
              }`}
            >
              {connResult.ok ? (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 text-emerald-600" />
              ) : (
                <X className="mt-0.5 h-3.5 w-3.5 text-red-600" />
              )}
              <div>
                <p className="font-medium">
                  {connResult.ok ? 'Connected' : 'Connection failed'}
                  {connResult.model ? ` · ${connResult.model}` : ''}
                  {connResult.responseTime !== undefined ? ` · ${connResult.responseTime} ms` : ''}
                </p>
                {connResult.error && <p className="mt-0.5 text-red-600">{connResult.error}</p>}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Reply behaviour */}
      <Card className="border-border/80 overflow-hidden shadow-xs">
        <CardHeader className="border-border/60 bg-muted/30 border-b pb-4">
          <CardTitle className="flex items-center gap-2 text-base font-semibold">
            <Bot className="text-primary h-4 w-4" /> Reply behaviour
          </CardTitle>
          <p className="text-muted-foreground text-xs">
            Control when the AI replies on its own and who takes over.
          </p>
        </CardHeader>
        <CardContent className="space-y-6 pt-5">
          {/* Reply mode segmented cards */}
          <div className="space-y-2.5">
            <Label className="text-sm font-medium">AI reply mode</Label>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {(
                [
                  {
                    value: 'disabled' as AiReplyMode,
                    title: 'Drafts only',
                    desc: 'AI suggests, your team sends',
                    Icon: Power,
                  },
                  {
                    value: 'test' as AiReplyMode,
                    title: 'Test mode',
                    desc: 'Auto-reply to approved numbers',
                    Icon: FlaskConical,
                  },
                  {
                    value: 'live' as AiReplyMode,
                    title: 'Live',
                    desc: 'Auto-reply to all customers',
                    Icon: Radio,
                  },
                ]
              ).map(({ value, title, desc, Icon }) => {
                const selected = replyMode === value;
                const blocked = disabled || !isActive || (value === 'live' && !canEdit);
                return (
                  <button
                    key={value}
                    type="button"
                    disabled={blocked}
                    onClick={() => setReplyMode(value)}
                    className={`relative flex items-start gap-3 rounded-lg border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                      selected
                        ? value === 'live'
                          ? 'border-emerald-500 bg-emerald-500/5 ring-2 ring-emerald-500/20'
                          : value === 'test'
                            ? 'border-amber-500 bg-amber-500/5 ring-2 ring-amber-500/20'
                            : 'border-primary bg-primary/5 ring-primary/20 ring-2'
                        : 'border-border hover:border-primary/40 hover:bg-muted/40'
                    }`}
                  >
                    <div
                      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md ${
                        selected
                          ? value === 'live'
                            ? 'bg-emerald-500 text-white'
                            : value === 'test'
                              ? 'bg-amber-500 text-white'
                              : 'bg-primary text-primary-foreground'
                          : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{title}</p>
                      <p className="text-muted-foreground text-xs">{desc}</p>
                    </div>
                    {selected && <Check className="absolute top-2.5 right-2.5 h-4 w-4" />}
                  </button>
                );
              })}
            </div>
            {!isActive && (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Turn on “Enable assistant” above to change the reply mode.
              </p>
            )}
          </div>

          {/* Test numbers */}
          {replyMode === 'test' && (
            <div className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3.5">
              <Label className="text-xs font-medium">Approved test numbers</Label>
              <div className="flex gap-2">
                <Input
                  value={newTestNumber}
                  onChange={(e) => setNewTestNumber(e.target.value)}
                  placeholder="Enter phone number"
                  disabled={disabled}
                  className="bg-background h-9 text-sm"
                />
                <Button
                  type="button"
                  variant="outline"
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
              {approvedTestNumbers.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {approvedTestNumbers.map((num) => (
                    <span
                      key={num}
                      className="bg-background border-border inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-xs"
                    >
                      {num}
                      {canEdit && (
                        <button
                          type="button"
                          onClick={() =>
                            setApprovedTestNumbers(approvedTestNumbers.filter((n) => n !== num))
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
              )}
            </div>
          )}

          {/* Settings rows */}
          <div className="divide-border border-border divide-y rounded-lg border">
            <div className="flex flex-col gap-2 p-3.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-2.5">
                <MessageSquare className="text-muted-foreground mt-0.5 h-4 w-4" />
                <div>
                  <p className="text-sm font-medium">Max AI replies per chat</p>
                  <p className="text-muted-foreground text-xs">
                    After this many replies the chat is handed to a human.
                  </p>
                </div>
              </div>
              <Input
                type="number"
                min={1}
                max={20}
                value={maxPerConversation}
                onChange={(e) =>
                  setMaxPerConversation(Math.min(20, Math.max(1, Number(e.target.value) || 1)))
                }
                disabled={disabled || !autoReplyEnabled}
                className="w-24 text-center"
              />
            </div>

            <div className="flex flex-col gap-2 p-3.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-2.5">
                <Users className="text-muted-foreground mt-0.5 h-4 w-4" />
                <div>
                  <p className="text-sm font-medium">Hand off to</p>
                  <p className="text-muted-foreground text-xs">
                    Who gets the chat when the AI can’t help.
                  </p>
                </div>
              </div>
              <Select
                value={handoffAgentId || '__shared__'}
                onValueChange={(v) => setHandoffAgentId(!v || v === '__shared__' ? '' : v)}
                disabled={disabled || !autoReplyEnabled}
              >
                <SelectTrigger className="w-full sm:w-56">
                  <SelectValue>
                    {handoffAgentId
                      ? (() => {
                          const m = members.find((x) => x.user_id === handoffAgentId);
                          return m ? memberLabel(m) : 'Team member';
                        })()
                      : 'Shared queue'}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__shared__">Shared queue</SelectItem>
                  {members.map((m) => (
                    <SelectItem key={m.user_id} value={m.user_id}>
                      {memberLabel(m)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-2 p-3.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-2.5">
                <Timer className="text-muted-foreground mt-0.5 h-4 w-4" />
                <div>
                  <p className="text-sm font-medium">Resume AI after human takeover</p>
                  <p className="text-muted-foreground text-xs">
                    How long after a human reply before the AI answers again.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Select
                  value={autoResumeMinutes}
                  onValueChange={(v) => setAutoResumeMinutes(v ?? 'manual')}
                  disabled={disabled}
                >
                  <SelectTrigger className="w-full sm:w-56">
                    <SelectValue>
                      {{
                        '15': '15 minutes',
                        '30': '30 minutes',
                        '60': '1 hour',
                        '240': '4 hours',
                        '1440': '24 hours',
                        manual: 'Manual resume only',
                        custom: 'Custom duration',
                      }[autoResumeMinutes] ?? autoResumeMinutes}
                    </SelectValue>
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
                      setCustomResumeMinutes(Math.max(1, Number(e.target.value) || 1))
                    }
                    disabled={disabled}
                    className="w-20"
                    title="Minutes"
                  />
                )}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Instructions */}
      <Card className="border-border/80 overflow-hidden shadow-xs">
        <CardHeader className="border-border/60 bg-muted/30 border-b pb-4">
          <CardTitle className="flex items-center gap-2 text-base font-semibold">
            <BookOpen className="text-primary h-4 w-4" /> Instructions
          </CardTitle>
          <p className="text-muted-foreground text-xs">
            Tell the AI about your business, tone, and rules. This is added to every reply.
          </p>
        </CardHeader>
        <CardContent className="space-y-2 pt-5">
          <Textarea
            value={systemPrompt}
            onChange={(e) => setSystemPrompt(e.target.value)}
            placeholder="Enter instructions"
            rows={8}
            disabled={disabled}
            className="font-mono text-sm leading-relaxed"
          />
          <div className="text-muted-foreground flex justify-end text-[11px]">
            {systemPrompt.length} characters
          </div>
        </CardContent>
      </Card>

      {/* Knowledge search */}
      <Card className="border-border/80 overflow-hidden shadow-xs">
        <button
          type="button"
          onClick={() => setShowAdvanced((s) => !s)}
          className="hover:bg-muted/30 flex w-full items-center justify-between px-6 py-4 text-left"
        >
          <div className="flex items-center gap-2">
            <KeyRound className="text-muted-foreground h-4 w-4" />
            <div>
              <p className="text-sm font-semibold">Knowledge search key (optional)</p>
              <p className="text-muted-foreground text-xs">
                OpenAI key for smarter document search. Leave empty to use keyword search.
              </p>
            </div>
          </div>
          {showAdvanced ? (
            <ChevronUp className="text-muted-foreground h-4 w-4" />
          ) : (
            <ChevronDown className="text-muted-foreground h-4 w-4" />
          )}
        </button>
        {showAdvanced && (
          <CardContent className="border-border/60 border-t pt-4">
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
              placeholder="Enter API key"
              disabled={disabled}
              autoComplete="off"
              className="font-mono text-sm"
            />
          </CardContent>
        )}
      </Card>

      {/* Sticky save bar */}
      <div className="bg-background/95 border-border sticky bottom-0 z-10 -mx-1 flex items-center justify-between rounded-xl border px-4 py-3 shadow-sm backdrop-blur">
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
            Remove configuration
          </Button>
        ) : (
          <span className="text-muted-foreground text-xs">Not saved yet</span>
        )}
        <Button onClick={handleSave} disabled={disabled} className="min-w-32">
          {saving ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <Save className="mr-2 h-4 w-4" />
          )}
          Save changes
        </Button>
      </div>
    </div>
  );
}
