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
import { getT } from '@/lib/i18n/translate';

const t = getT('LibErrors');

export const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

interface OpenAiResponse {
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

/**
 * Call OpenAI's Chat Completions endpoint with the caller's own key.
 * Returns the raw assistant text + token usage (handoff parsing happens
 * in `generateReply`).
 */
export async function generateOpenAi(
  args: ProviderArgs
): Promise<ProviderResult> {
  const {
    apiKey,
    model,
    systemPrompt,
    messages,
    timeoutMs,
    tools,
    toolChoice,
    parallelToolCalls,
  } = args;

  const requestBody: Record<string, unknown> = {
    model,
    messages: toOpenAiMessages(systemPrompt, messages),
    max_completion_tokens: MAX_OUTPUT_TOKENS,
  };
  const openAiTools = toOpenAiTools(tools);
  if (openAiTools) {
    requestBody.tools = openAiTools;
    requestBody.tool_choice = toolChoice ?? 'auto';
    if (parallelToolCalls === false) {
      requestBody.parallel_tool_calls = false;
    }
  }

  let res: Response;
  try {
    res = await fetch(OPENAI_URL, {
      method: 'POST',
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

  if (!res.ok) {
    throw await providerHttpError('OpenAI', res);
  }

  const data = (await res.json().catch(() => null)) as OpenAiResponse | null;
  const msg = data?.choices?.[0]?.message;
  const text = typeof msg?.content === 'string' ? msg.content : '';
  const toolCalls = parseOpenAiToolCalls(msg?.tool_calls);
  if (!text.trim() && toolCalls.length === 0) {
    throw new AiError(t('ai.emptyResponse', { provider: 'OpenAI' }), {
      code: 'empty_response',
    });
  }
  const usage = normalizeUsage({
    prompt: data?.usage?.prompt_tokens,
    completion: data?.usage?.completion_tokens,
    total: data?.usage?.total_tokens,
  });
  return { text, ...(toolCalls.length > 0 ? { toolCalls } : {}), usage };
}
