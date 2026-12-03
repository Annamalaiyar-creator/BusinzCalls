import { AiError, type AiConfig, type ChatMessage } from './types';
import { MAX_OUTPUT_TOKENS, aiRequestTimeoutMs } from './defaults';
import {
  ANTHROPIC_URL,
  ANTHROPIC_VERSION,
  normalizeForAnthropic,
} from './providers/anthropic';
import { OPENAI_URL } from './providers/openai';
import {
  assertProviderUrlAllowed,
  normalizeOpenAiCompatibleBaseUrl,
} from './providers/openai-compatible';
import {
  mergeConsecutive,
  providerHttpError,
  toNetworkError,
} from './providers/shared';

export type StreamChunk = { type: 'text' | 'thinking'; text: string };

/** Yield the `data:` payloads of a server-sent-events body. */
export async function* sseData(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done
        ? decoder.decode()
        : decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = done ? '' : (lines.pop() ?? '');
      for (const line of lines) {
        if (line.startsWith('data:')) yield line.slice(5).trim();
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

interface StreamEvent {
  // OpenAI-compatible
  choices?: {
    delta?: {
      content?: string;
      reasoning?: string;
      reasoning_content?: string;
    };
  }[];
  // Anthropic
  type?: string;
  delta?: { type?: string; text?: string; thinking?: string };
  // Either, mid-stream
  error?: { message?: string } | string;
}

/**
 * Stream a reply from the account's provider as it is generated. Same
 * model, key and URL checks as `generateReply`, which waits for the whole
 * answer instead.
 */
export async function* streamReply(args: {
  config: AiConfig;
  systemPrompt: string;
  messages: ChatMessage[];
  signal?: AbortSignal;
  /** Only for OpenAI-compatible hosts; others may reject it. */
  temperature?: number;
}): AsyncGenerator<StreamChunk> {
  const { config, systemPrompt, messages } = args;
  const timeout = AbortSignal.timeout(aiRequestTimeoutMs());
  const signal = args.signal
    ? AbortSignal.any([args.signal, timeout])
    : timeout;

  let url: string;
  let headers: Record<string, string>;
  let body: Record<string, unknown>;
  const chat = [
    { role: 'system', content: systemPrompt },
    ...mergeConsecutive(messages),
  ];
  if (config.provider === 'anthropic') {
    url = ANTHROPIC_URL;
    headers = {
      'x-api-key': config.apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
    };
    body = {
      model: config.model,
      system: systemPrompt,
      max_tokens: MAX_OUTPUT_TOKENS,
      messages: normalizeForAnthropic(messages),
    };
  } else if (config.provider === 'openai') {
    url = OPENAI_URL;
    headers = { Authorization: `Bearer ${config.apiKey}` };
    body = {
      model: config.model,
      messages: chat,
      max_completion_tokens: MAX_OUTPUT_TOKENS,
    };
  } else {
    url = normalizeOpenAiCompatibleBaseUrl(config.baseUrl ?? '');
    await assertProviderUrlAllowed(url);
    headers = { Authorization: `Bearer ${config.apiKey}` };
    body = {
      model: config.model,
      messages: chat,
      max_tokens: MAX_OUTPUT_TOKENS,
      ...(args.temperature !== undefined && { temperature: args.temperature }),
    };
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, stream: true }),
      signal,
    });
    if (!res.ok || !res.body) {
      throw await providerHttpError('AI provider', res);
    }
    for await (const data of sseData(res.body)) {
      if (data === '[DONE]') return;
      let event: StreamEvent;
      try {
        event = JSON.parse(data) as StreamEvent;
      } catch {
        continue; // keep-alive or a provider-specific comment
      }
      if (event.error) {
        throw new AiError(
          typeof event.error === 'string'
            ? event.error
            : (event.error.message ?? 'AI provider error'),
          { code: 'provider_error' }
        );
      }
      const delta = event.choices?.[0]?.delta;
      const thinking =
        delta?.reasoning || delta?.reasoning_content || event.delta?.thinking;
      if (thinking) yield { type: 'thinking', text: thinking };
      const text = delta?.content || event.delta?.text;
      if (text) yield { type: 'text', text };
    }
  } catch (err) {
    throw err instanceof AiError ? err : toNetworkError(err);
  }
}
