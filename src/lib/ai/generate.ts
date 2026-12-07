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

/**
 * Generate the next reply from the account's configured provider.
 * Dispatches to the right adapter, then parses the handoff sentinel out
 * of the raw text. Throws `AiError` on any provider/network failure.
 */
export async function generateReply(
  args: GenerateArgs
): Promise<GenerateResult> {
  const { config, systemPrompt, messages, tools, toolChoice, parallelToolCalls } = args;
  const timeoutMs = aiRequestTimeoutMs();
  const providerArgs = {
    apiKey: config.apiKey,
    model: config.model,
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

  const orgQuotaKey = deriveOrgQuotaKey(config.provider, config.baseUrl, config.apiKey);
  const result = await executeManagedAiRequest({
    accountId: args.accountId,
    provider: config.provider,
    orgQuotaKey,
    fn: runProvider,
  });

  return parseGeneration(result.text, result.usage, result.toolCalls);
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
