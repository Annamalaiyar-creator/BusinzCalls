'use client';

import { useCallback, useEffect, useState } from 'react';
import { KeyRound, Loader2, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

type AiProvider = 'openai' | 'anthropic' | 'openai_compatible';
type AiTaskTag = 'all' | 'routing' | 'replies' | 'outreach';

interface PoolKey {
  id: string;
  label: string;
  provider: AiProvider;
  model: string;
  baseUrl: string | null;
  taskTag: AiTaskTag;
  priority: number;
  isActive: boolean;
  lastUsedAt: string | null;
  lastError: string | null;
}

const PRESETS: Record<string, { label: string; provider: AiProvider; baseUrl: string; model: string }> = {
  groq: {
    label: 'Groq (Free Tier)',
    provider: 'openai_compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'openai/gpt-oss-20b',
  },
  gemini: {
    label: 'Google Gemini (Free Tier)',
    provider: 'openai_compatible',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash-lite',
  },
  deepseek: {
    label: 'DeepSeek',
    provider: 'openai_compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  mistral: {
    label: 'Mistral',
    provider: 'openai_compatible',
    baseUrl: 'https://api.mistral.ai/v1',
    model: 'mistral-small-latest',
  },
  openrouter: {
    label: 'OpenRouter (Multi-Model)',
    provider: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash',
  },
  custom: {
    label: 'Custom OpenAI-Compatible API',
    provider: 'openai_compatible',
    baseUrl: '',
    model: '',
  },
  ollama: {
    label: 'Ollama (Local Free)',
    provider: 'openai_compatible',
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3.2',
  },
  lmstudio: {
    label: 'LM Studio (Local Free)',
    provider: 'openai_compatible',
    baseUrl: 'http://localhost:1234/v1',
    model: 'local-model',
  },
  openai: {
    label: 'OpenAI',
    provider: 'openai',
    baseUrl: '',
    model: 'gpt-5.4-mini',
  },
  anthropic: {
    label: 'Anthropic Claude',
    provider: 'anthropic',
    baseUrl: '',
    model: 'claude-3-5-sonnet-latest',
  },
};

const TASK_BADGE: Record<AiTaskTag, string> = {
  all: 'bg-slate-100 text-slate-700',
  routing: 'bg-blue-50 text-blue-700',
  replies: 'bg-emerald-50 text-emerald-700',
  outreach: 'bg-purple-50 text-purple-700',
};

export function AiKeyPoolCard() {
  const [keys, setKeys] = useState<PoolKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [label, setLabel] = useState('');
  const [preset, setPreset] = useState('groq');
  const [model, setModel] = useState(PRESETS.groq.model);
  const [baseUrl, setBaseUrl] = useState(PRESETS.groq.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [taskTag, setTaskTag] = useState<AiTaskTag>('all');
  const [priority, setPriority] = useState(10);

  const loadKeys = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/ai/key-pool');
      if (res.ok) {
        const json = (await res.json()) as { keys?: PoolKey[] };
        setKeys(json.keys ?? []);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  const applyPreset = (key: string) => {
    setPreset(key);
    const p = PRESETS[key];
    if (p) {
      setModel(p.model);
      setBaseUrl(p.baseUrl);
    }
  };

  const handleAdd = async () => {
    const p = PRESETS[preset] ?? PRESETS.groq;
    if (!model.trim()) {
      toast.error('Enter a model name.');
      return;
    }
    const isLocal = baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1');
    if (!isLocal && !apiKey.trim()) {
      toast.error('Enter an API key.');
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/ai/key-pool', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: label.trim() || `${p.label} · ${taskTag}`,
          provider: p.provider,
          model: model.trim(),
          baseUrl: baseUrl.trim() || null,
          apiKey: apiKey.trim() || 'local-free',
          taskTag,
          priority: Number(priority) || 10,
        }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to add key');
      toast.success('Added key to pool.');
      setLabel('');
      setApiKey('');
      await loadKeys();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to add key');
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (item: PoolKey, isActive: boolean) => {
    const res = await fetch(`/api/ai/key-pool/${item.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive }),
    });
    if (!res.ok) {
      toast.error('Failed to update key');
      return;
    }
    await loadKeys();
  };

  const handleDelete = async (id: string) => {
    const res = await fetch(`/api/ai/key-pool/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      toast.error('Failed to delete key');
      return;
    }
    toast.success('Removed key from pool.');
    await loadKeys();
  };

  return (
    <Card className="mt-6">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <KeyRound className="h-4 w-4" />
          Multi-Key Pool &amp; Task Routing
        </CardTitle>
        <CardDescription>
          Add extra API keys tagged by task (Routing, Replies, Outreach, or All backup). If one key hits a rate limit or quota error, BusinzCalls automatically fails over to the next key.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid grid-cols-1 gap-3 rounded-lg border p-4 sm:grid-cols-2 lg:grid-cols-3">
          <div className="space-y-1.5">
            <Label className="text-xs">Label</Label>
            <Input
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Enter label"
              className="placeholder:text-muted-foreground/50"
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">Provider</Label>
            <Select value={preset} onValueChange={(v) => v && applyPreset(v)}>
              <SelectTrigger>
                <SelectValue placeholder="Select provider" />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(PRESETS).map(([k, v]) => (
                  <SelectItem key={k} value={k}>
                    {v.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">Task</Label>
            <Select value={taskTag} onValueChange={(v) => v && setTaskTag(v as AiTaskTag)}>
              <SelectTrigger>
                <SelectValue placeholder="Select task" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All (Backup / Failover)</SelectItem>
                <SelectItem value="routing">Routing &amp; Assignment</SelectItem>
                <SelectItem value="replies">Customer WhatsApp Replies</SelectItem>
                <SelectItem value="outreach">Outreach Research &amp; Drafts</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">Model</Label>
            <Input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="Enter model"
              className="placeholder:text-muted-foreground/50"
            />
          </div>
          {PRESETS[preset]?.provider === 'openai_compatible' && (
            <div className="space-y-1.5 sm:col-span-2 lg:col-span-3">
              <Label className="text-xs">Base URL</Label>
              <Input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
                className="font-mono text-sm placeholder:text-muted-foreground/50"
              />
            </div>
          )}
          <div className="space-y-1.5">
            <Label className="text-xs">API Key</Label>
            <Input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="Enter API key"
              className="placeholder:text-muted-foreground/50"
            />
          </div>
          <div className="flex items-end gap-2">
            <div className="w-20 space-y-1.5">
              <Label className="text-xs">Order</Label>
              <Input
                type="number"
                min={1}
                max={999}
                value={priority}
                onChange={(e) => setPriority(Number(e.target.value))}
              />
            </div>
            <Button type="button" onClick={() => void handleAdd()} disabled={saving} className="flex-1">
              {saving ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Plus className="mr-1.5 h-4 w-4" />}
              Add Key
            </Button>
          </div>
        </div>

        {loading ? (
          <p className="text-muted-foreground flex items-center gap-2 text-xs">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            Loading pool keys...
          </p>
        ) : keys.length === 0 ? (
          <p className="text-muted-foreground text-xs">
            No extra keys added yet. Your primary AI configuration above is used for all tasks.
          </p>
        ) : (
          <div className="space-y-2">
            {keys.map((k) => (
              <div
                key={k.id}
                className="flex flex-col gap-2 rounded-lg border px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{k.label}</span>
                    <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium capitalize ${TASK_BADGE[k.taskTag]}`}>
                      {k.taskTag === 'all' ? 'All (backup)' : k.taskTag}
                    </span>
                    <span className="text-muted-foreground text-[11px]">#{k.priority}</span>
                  </div>
                  <p className="text-muted-foreground text-xs">
                    {k.provider} · {k.model}
                  </p>
                  {k.lastError && (
                    <p className="text-[11px] text-red-600">Last error: {k.lastError}</p>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    checked={k.isActive}
                    onCheckedChange={(val) => void handleToggle(k, val)}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleDelete(k.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-red-600" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
