import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import {
  assertProviderUrlAllowed,
  normalizeOpenAiCompatibleBaseUrl,
} from '@/lib/ai/providers/openai-compatible';

// Known model lists for providers that don't expose a list endpoint.
const KNOWN_MODELS: Record<string, string[]> = {
  openai: [
    'gpt-5.4-mini',
    'gpt-4o',
    'gpt-4o-mini',
    'gpt-4-turbo',
    'o1',
    'o1-mini',
    'o3-mini',
  ],
  anthropic: [
    'claude-haiku-4-5-20251001',
    'claude-sonnet-4-5-20250929',
    'claude-opus-4-5-20251101',
  ],
  gemini: [
    'gemini-2.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-4-hydrogen',
  ],
  groq: [
    'llama-3.3-70b-versatile',
    'llama-3.1-8b-instant',
    'llama-3.2-90b-vision-preview',
    'mixtral-8x7b-32768',
    'gemma2-9b-it',
  ],
  deepseek: ['deepseek-chat', 'deepseek-reasoner'],
  xai: ['grok-2', 'grok-2-vision-1212', 'grok-beta'],
  mistral: [
    'mistral-large-latest',
    'mistral-small-latest',
    'codestral-latest',
    'pixtral-large-latest',
    'ministral-8b-latest',
  ],
  openrouter: [],
  huggingface: [],
  together: [],
  cerebras: ['llama3.1-8b', 'llama3.1-70b'],
  perplexity: ['sonar', 'sonar-pro', 'sonar-reasoning', 'sonar-reasoning-pro'],
  azure: [],
  nvidia: [],
  fireworks: [],
  bedrock: [],
  custom: [],
};

// Base URLs for providers (OpenAI-compatible)
const PROVIDER_BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  groq: 'https://api.groq.com/openai/v1',
  deepseek: 'https://api.deepseek.com/v1',
  xai: 'https://api.x.ai/v1',
  mistral: 'https://api.mistral.ai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  together: 'https://api.together.xyz/v1',
  cerebras: 'https://api.cerebras.ai/v1',
  perplexity: 'https://api.perplexity.ai',
  fireworks: 'https://api.fireworks.ai/inference/v1',
  nvidia: 'https://integrate.api.nvidia.com/v1',
  huggingface: 'https://api-inference.huggingface.co/v1',
  custom: '',
};

async function fetchAnthropicModels(apiKey: string): Promise<string[]> {
  try {
    const res = await fetch('https://api.anthropic.com/v1/models?limit=100', {
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: { id: string }[] };
    return (data.data ?? []).map((m) => m.id).filter(Boolean);
  } catch {
    return [];
  }
}

export async function POST(request: Request) {
  try {
    const { userId } = await requireRole('admin');
    const limit = checkRateLimit(`ai-models:${userId}`, RATE_LIMITS.aiDraft);
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => ({}));
    const provider = typeof body?.provider === 'string' ? body.provider : '';
    const apiKey = typeof body?.api_key === 'string' ? body.api_key.trim() : '';
    const baseUrl =
      typeof body?.base_url === 'string' ? body.base_url.trim() : '';

    if (provider === 'anthropic') {
      const models = apiKey ? await fetchAnthropicModels(apiKey) : [];
      return NextResponse.json(
        models.length > 0
          ? { models, source: 'api' }
          : { models: KNOWN_MODELS.anthropic, source: 'known' }
      );
    }

    // Azure OpenAI: needs deployment name; return known list
    if (provider === 'azure') {
      return NextResponse.json({
        models: KNOWN_MODELS.azure.length
          ? KNOWN_MODELS.azure
          : ['gpt-4o', 'gpt-4', 'gpt-35-turbo'],
        source: 'known',
      });
    }

    // Bedrock: known list
    if (provider === 'bedrock') {
      return NextResponse.json({
        models: [
          'anthropic.claude-3-5-sonnet-20241022-v2:0',
          'anthropic.claude-3-haiku-20240307-v1:0',
          'meta.llama3-1-70b-instruct-v1:0',
          'amazon.titan-text-express-v1',
        ],
        source: 'known',
      });
    }

    // Determine base URL
    let url = baseUrl;
    if (!url && PROVIDER_BASE_URLS[provider]) {
      url = PROVIDER_BASE_URLS[provider];
    }
    if (provider === 'ollama' && !url) {
      url = 'http://localhost:11434/v1';
    }

    // Ollama: fetch installed models from local server
    if (provider === 'ollama') {
      try {
        const endpoint = normalizeOpenAiCompatibleBaseUrl(url);
        await assertProviderUrlAllowed(endpoint);
        const res = await fetch(new URL('/api/tags', endpoint), {
          redirect: 'manual',
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const data = (await res.json()) as { models?: { name: string }[] };
          const models = (data.models ?? []).map((m) => m.name);
          if (models.length > 0) {
            return NextResponse.json({ models, source: 'ollama' });
          }
        }
      } catch {
        // fall through to known list
      }
    }

    // OpenAI-compatible: try /models endpoint
    if (url) {
      try {
        const normalized = normalizeOpenAiCompatibleBaseUrl(url);
        await assertProviderUrlAllowed(normalized);
        const modelsUrl = normalized.replace(/\/chat\/completions$/, '/models');
        const headers: Record<string, string> = {};
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
        const res = await fetch(modelsUrl, {
          headers,
          redirect: 'manual',
          signal: AbortSignal.timeout(10000),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            data?: { id: string }[];
            models?: { id?: string; name?: string }[];
          };
          let models: string[] = [];
          if (Array.isArray(data?.data)) {
            models = data.data.map((m) => m.id).filter(Boolean);
          } else if (Array.isArray(data?.models)) {
            models = data.models
              .map((m) => m.id || m.name)
              .filter(Boolean) as string[];
          }
          if (models.length > 0) {
            return NextResponse.json({
              models: [...new Set(models)].sort(),
              source: 'api',
            });
          }
        }
      } catch {
        // fall through
      }
    }

    // Fallback to known list
    const known = KNOWN_MODELS[provider] ?? [];
    return NextResponse.json({ models: known, source: 'known' });
  } catch (err) {
    return toErrorResponse(err);
  }
}
