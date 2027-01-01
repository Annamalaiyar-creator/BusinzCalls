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
import { markAiPoolKeyStatus, resolveAiPoolKeysForTask } from './key-pool';

export interface GenerateArgs {
  config: AiConfig;
  accountId?: string;
  /** Optional task routing hint to prioritize matching keys from the Multi-Key Pool. */
  task?: 'routing' | 'replies' | 'outreach';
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

  // Build ordered key/config chain:
  // 1) Task-specific pool keys (if accountId + task match)
  // 2) Primary configured key
  // 3) Backup 'all' pool keys
  type AttemptConfig = { poolKeyId: string | null; cfg: AiConfig };
  const attemptChain: AttemptConfig[] = [];

  if (args.accountId) {
    const poolKeys = await resolveAiPoolKeysForTask(args.accountId, args.task).catch(() => []);
    const taskSpecific = poolKeys.filter((k) => args.task && k.taskTag === args.task);
    const generalBackup = poolKeys.filter((k) => !args.task || k.taskTag === 'all');

    for (const k of taskSpecific) {
      attemptChain.push({
        poolKeyId: k.id,
        cfg: { ...config, provider: k.provider, model: k.model, baseUrl: k.baseUrl, apiKey: k.apiKey },
      });
    }
    attemptChain.push({ poolKeyId: null, cfg: config });
    for (const k of generalBackup) {
      attemptChain.push({
        poolKeyId: k.id,
        cfg: { ...config, provider: k.provider, model: k.model, baseUrl: k.baseUrl, apiKey: k.apiKey },
      });
    }
  } else {
    attemptChain.push({ poolKeyId: null, cfg: config });
  }

  let lastError: unknown;

  for (let a = 0; a < attemptChain.length; a++) {
    const { poolKeyId, cfg } = attemptChain[a];
    const hasNextConfig = a < attemptChain.length - 1;
    const candidates = resolveModelCandidates(cfg);
    const orgQuotaKey = deriveOrgQuotaKey(cfg.provider, cfg.baseUrl, cfg.apiKey);

    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      const providerArgs = {
        apiKey: cfg.apiKey,
        model,
        systemPrompt,
        messages,
        timeoutMs,
        baseUrl: cfg.baseUrl,
        tools,
        toolChoice,
        parallelToolCalls,
      };

      const runProvider = (): Promise<ProviderResult> => {
        switch (cfg.provider) {
          case 'openai':
            return generateOpenAi(providerArgs);
          case 'openai_compatible':
            return generateOpenAiCompatible(providerArgs);
          case 'anthropic':
            return generateAnthropic(providerArgs);
          default:
            throw new AiError(`Unsupported AI provider: ${cfg.provider}`, {
              code: 'unsupported_provider',
              status: 400,
            });
        }
      };

      try {
        const result = await executeManagedAiRequest({
          accountId: args.accountId,
          provider: cfg.provider,
          orgQuotaKey,
          fn: runProvider,
        });

        if (poolKeyId) {
          void markAiPoolKeyStatus(poolKeyId, null);
        }
        return parseGeneration(result.text, result.usage, result.toolCalls);
      } catch (err) {
        lastError = err;
        if (poolKeyId) {
          void markAiPoolKeyStatus(
            poolKeyId,
            err instanceof Error ? err.message : String(err)
          );
        }
        const hasNextModel = i < candidates.length - 1;
        const canFallback =
          err instanceof AiError && FALLBACK_ELIGIBLE_ERROR_CODES.has(err.code);
        const canFailoverKey =
          err instanceof AiError &&
          (FALLBACK_ELIGIBLE_ERROR_CODES.has(err.code) ||
            err.code === 'invalid_key' ||
            err.code === 'auth_error');

        if (hasNextModel && canFallback) {
          console.warn(
            `[AI Model Fallback] ${model} failed (${err.code}: ${err.message}); switching to ${candidates[i + 1]}`
          );
          continue;
        }
        if (hasNextConfig && canFailoverKey) {
          console.warn(
            `[AI Key Pool Failover] ${cfg.provider}/${model} failed (${err.code}); trying next pool key`
          );
          break;
        }
        throw err;
      }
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
