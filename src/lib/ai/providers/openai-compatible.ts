import { AiError, type ProviderResult } from '../types';
import { MAX_OUTPUT_TOKENS } from '../defaults';
import {
  normalizeUsage,
  parseOpenAiToolCalls,
  providerHttpError,
  toNetworkError,
  toOpenAiMessages,
  toOpenAiTools,
  type ProviderArgs,
  type RawOpenAiToolCall,
} from './shared';
import { isDeliverableUrl } from '@/lib/webhooks/ssrf';
import { getT } from '@/lib/i18n/translate';

const t = getT('LibErrors');

const PRIVATE_HOST_ALLOWLIST_ENV = 'AI_PROVIDER_ALLOWED_PRIVATE_HOSTS';

/** Has the operator allowed AI servers on this machine? */
export function localAiAllowed(): boolean {
  return allowedPrivateHosts().has('localhost');
}

function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

function allowedPrivateHosts(): Set<string> {
  return new Set(
    (process.env[PRIVATE_HOST_ALLOWLIST_ENV] ?? '')
      .split(',')
      .map(normalizeHost)
      .filter(Boolean)
  );
}

export function normalizeOpenAiCompatibleBaseUrl(baseUrl: string): string {
  const value = baseUrl.trim().replace(/\/+$/, '');
  if (!value) {
    throw new AiError(t('ai.compatBaseUrlRequired'), {
      code: 'invalid_base_url',
      status: 400,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AiError(t('ai.compatBaseUrlInvalid'), {
      code: 'invalid_base_url',
      status: 400,
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AiError(t('ai.compatBaseUrlProtocol'), {
      code: 'invalid_base_url',
      status: 400,
    });
  }

  if (
    parsed.protocol === 'http:' &&
    !allowedPrivateHosts().has(normalizeHost(parsed.hostname))
  ) {
    throw new AiError(
      t('ai.compatBaseUrlHttpsRequired', {
        envVar: PRIVATE_HOST_ALLOWLIST_ENV,
      }),
      {
        code: 'invalid_base_url',
        status: 400,
      }
    );
  }

  if (parsed.username || parsed.password) {
    throw new AiError(t('ai.compatBaseUrlCredentials'), {
      code: 'invalid_base_url',
      status: 400,
    });
  }

  if (parsed.search || parsed.hash) {
    throw new AiError(t('ai.compatBaseUrlQuery'), {
      code: 'invalid_base_url',
      status: 400,
    });
  }

  const normalized = parsed.toString().replace(/\/+$/, '');
  return normalized.endsWith('/chat/completions')
    ? normalized
    : `${normalized}/chat/completions`;
}

/**
 * Throw unless `endpoint` is publicly routable or explicitly allow-listed
 * by the operator. Call before every request to a user-supplied URL.
 */
export async function assertProviderUrlAllowed(
  endpoint: string
): Promise<void> {
  let deliverable = false;
  try {
    deliverable = await isDeliverableUrl(endpoint, {
      allowPrivateHosts: allowedPrivateHosts(),
    });
  } catch {
    deliverable = false;
  }

  if (!deliverable) {
    throw new AiError(
      t('ai.compatBlockedUrl', { envVar: PRIVATE_HOST_ALLOWLIST_ENV }),
      {
        code: 'blocked_url',
        status: 400,
      }
    );
  }
}

interface OpenAiCompatibleResponse {
  choices?: {
    message?: {
      content?: string | null;
      tool_calls?: RawOpenAiToolCall[];
    };
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

export async function generateOpenAiCompatible(
  args: ProviderArgs
): Promise<ProviderResult> {
  const {
    apiKey,
    model,
    systemPrompt,
    messages,
    timeoutMs,
    baseUrl,
    tools,
    toolChoice,
    parallelToolCalls,
  } = args;
  const endpoint = normalizeOpenAiCompatibleBaseUrl(baseUrl ?? '');
  await assertProviderUrlAllowed(endpoint);

  // Ollama supports a `think` flag to disable chain-of-thought reasoning,
  // which makes reasoning models (e.g. deepseek-r1) respond much faster.
  // Only send it for local Ollama endpoints to avoid confusing other
  // OpenAI-compatible providers.
  const isOllama = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(
    endpoint
  );
  const requestBody: Record<string, unknown> = {
    model,
    messages: toOpenAiMessages(systemPrompt, messages),
    max_tokens: MAX_OUTPUT_TOKENS,
  };
  const openAiTools = toOpenAiTools(tools);
  if (openAiTools) {
    requestBody.tools = openAiTools;
    requestBody.tool_choice = toolChoice ?? 'auto';
    if (parallelToolCalls === false) {
      requestBody.parallel_tool_calls = false;
    }
  }
  if (isOllama) requestBody.think = false;

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw toNetworkError(err);
  }

  if (!res.ok) throw await providerHttpError('OpenAI-compatible provider', res);

  const data = (await res
    .json()
    .catch(() => null)) as OpenAiCompatibleResponse | null;
  const msg = data?.choices?.[0]?.message;
  const text = typeof msg?.content === 'string' ? msg.content : '';
  const toolCalls = parseOpenAiToolCalls(msg?.tool_calls);
  if (!text.trim() && toolCalls.length === 0) {
    throw new AiError(
      t('ai.emptyResponse', { provider: 'OpenAI-compatible provider' }),
      {
        code: 'empty_response',
      }
    );
  }

  return {
    text,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    usage: normalizeUsage({
      prompt: data?.usage?.prompt_tokens,
      completion: data?.usage?.completion_tokens,
      total: data?.usage?.total_tokens,
    }),
  };
}
