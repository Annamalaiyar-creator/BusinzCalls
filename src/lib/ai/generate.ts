import {
  AiError,
  type AiConfig,
  type AiUsage,
  type GenerateResult,
  type ProviderResult,
  type ToolCall,
  type ToolChatMessage,
  type ToolDefinition,
} from './types';
import { HANDOFF_SENTINEL, aiRequestTimeoutMs } from './defaults';
import { withProviderRateLimitAndRetry } from './rate-limiter';
import { deriveOrgQuotaKey, executeManagedAiRequest } from './request-manager';
import { generateOpenAi } from './providers/openai';
import { generateOpenAiCompatible } from './providers/openai-compatible';
import { generateAnthropic } from './providers/anthropic';

export interface GenerateArgs {
  config: AiConfig;
  accountId?: string;
  /** Fully-built system prompt (see `buildSystemPrompt`). */
  systemPrompt: string;
  /** Recent conversation turns, oldest first. */
  messages: ToolChatMessage[];
  tools?: ToolDefinition[];
  toolChoice?: 'auto' | 'none';
  parallelToolCalls?: boolean;
}

const GROQ_FREE_FALLBACK_MODELS = [
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b',
  'llama-3.1-8b-instant',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'qwen/qwen3-32b',
] as const;

const FALLBACK_ELIGIBLE_ERROR_CODES = new Set([
  'rate_limited',
  'timeout',
  'provider_error',
]);

/**
 * Build the ordered list of models to try for a request.
 * Supports comma-separated models in `config.model` and automatically appends
 * Groq free-tier fallback models when using `api.groq.com`.
 */
export function resolveModelCandidates(config: AiConfig): string[] {
  const configured = config.model
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  const candidates = configured.length > 0 ? [...configured] : [config.model];

  const isGroq =
    config.provider === 'openai_compatible' &&
    typeof config.baseUrl === 'string' &&
    config.baseUrl.toLowerCase().includes('api.groq.com');

  if (isGroq) {
    for (const fallback of GROQ_FREE_FALLBACK_MODELS) {
      if (!candidates.includes(fallback)) {
        candidates.push(fallback);
      }
    }
  }

  return candidates;
}

/**
 * Generate the next reply from the account's configured provider.
 * Dispatches to the right adapter, automatically falls back across configured
 * or Groq free-tier models on quota/rate-limit/provider errors, then parses
 * the handoff sentinel out of the raw text.
 */
export async function generateReply(
  args: GenerateArgs
): Promise<GenerateResult> {
  const { config, systemPrompt, messages, tools, toolChoice, parallelToolCalls } = args;
  const timeoutMs = aiRequestTimeoutMs();
  const candidates = resolveModelCandidates(config);
  const orgQuotaKey = deriveOrgQuotaKey(config.provider, config.baseUrl, config.apiKey);

  let lastError: unknown;

  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    const providerArgs = {
      apiKey: config.apiKey,
      model,
      systemPrompt,
      messages,
      timeoutMs,
      baseUrl: config.baseUrl,
      tools,
      toolChoice,
      parallelToolCalls,
    };

    const runProvider = (): Promise<ProviderResult> => {
      switch (config.provider) {
        case 'openai':
          return generateOpenAi(providerArgs);
        case 'openai_compatible':
          return generateOpenAiCompatible(providerArgs);
        case 'anthropic':
          return generateAnthropic(providerArgs);
        default:
          throw new AiError(`Unsupported AI provider: ${config.provider}`, {
            code: 'unsupported_provider',
            status: 400,
          });
      }
    };

    try {
      const result = await executeManagedAiRequest({
        accountId: args.accountId,
        provider: config.provider,
        orgQuotaKey,
        fn: runProvider,
      });

      return parseGeneration(result.text, result.usage, result.toolCalls);
    } catch (err) {
      lastError = err;
      const hasNext = i < candidates.length - 1;
      const canFallback =
        err instanceof AiError && FALLBACK_ELIGIBLE_ERROR_CODES.has(err.code);
      if (!hasNext || !canFallback) {
        throw err;
      }
      console.warn(
        `[AI Model Fallback] ${model} failed (${err.code}: ${err.message}); switching to ${candidates[i + 1]}`
      );
    }
  }

  throw lastError;
}

/**
 * Split the raw model output into `{ text, handoff, usage }`. The
 * sentinel can appear alone or trailing a partial reply; either way we
 * treat the turn as a handoff and strip the marker from any remaining
 * text. `usage` is passed straight through (null when the provider
 * didn't report it).
 */
export function parseGeneration(
  raw: string,
  usage: AiUsage | null = null,
  toolCalls?: ToolCall[]
): GenerateResult {
  const handoff = raw.includes(HANDOFF_SENTINEL);
  const text = raw.split(HANDOFF_SENTINEL).join('').trim();
  return {
    text,
    handoff,
    usage,
    ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
  };
}
