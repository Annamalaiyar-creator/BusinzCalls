import {
  AiError,
  type AiUsage,
  type ChatMessage,
  type ToolCall,
  type ToolChatMessage,
  type ToolDefinition,
} from '../types';
import { getT } from '@/lib/i18n/translate';

const t = getT('LibErrors');

// ============================================================
// Bits shared by the OpenAI + Anthropic adapters.
// ============================================================

export interface ProviderArgs {
  apiKey: string;
  model: string;
  systemPrompt: string;
  messages: ToolChatMessage[];
  timeoutMs: number;
  /** Custom OpenAI-compatible base URL; omitted for native providers. */
  baseUrl?: string | null;
  tools?: ToolDefinition[];
  toolChoice?: 'auto' | 'none';
  parallelToolCalls?: boolean;
}

/**
 * Coerce a provider's usage block into our normalized `AiUsage`, tolerant
 * of missing/partial fields (providers differ and older API versions may
 * omit counts). Returns null when there's nothing usable, so logging can
 * distinguish "no usage reported" from "zero tokens". `total` falls back
 * to prompt + completion when the provider doesn't send it (Anthropic).
 */
export function normalizeUsage(raw: {
  prompt?: unknown;
  completion?: unknown;
  total?: unknown;
}): AiUsage | null {
  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
  const promptTokens = num(raw.prompt);
  const completionTokens = num(raw.completion);
  const total = num(raw.total);
  const totalTokens = total > 0 ? total : promptTokens + completionTokens;
  if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) {
    return null;
  }
  return { promptTokens, completionTokens, totalTokens };
}

/** Map a fetch rejection (timeout / DNS / offline) to a typed AiError. */
export function toNetworkError(err: unknown): AiError {
  if (err instanceof DOMException && err.name === 'TimeoutError') {
    return new AiError(t('ai.timeout'), {
      code: 'timeout',
      status: 504,
    });
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new AiError(t('ai.unreachable', { message: msg }), {
    code: 'network_error',
    status: 502,
  });
}

/** Build a typed AiError from a non-2xx provider response, pulling the
 *  provider's own error message out of the JSON body when present. */
export async function providerHttpError(
  provider: string,
  res: Response
): Promise<AiError> {
  let detail = '';
  try {
    const rawText = await res.text();
    if (rawText) {
      try {
        const body = JSON.parse(rawText) as
          | { error?: { message?: string } | string }
          | Array<{ error?: { message?: string } | string }>;
        const first = Array.isArray(body) ? body[0] : body;
        detail =
          typeof first?.error === 'string'
            ? first.error
            : (first?.error?.message ?? '');
      } catch {
        // Non-JSON error body — keep a short plain-text snippet.
      }
      if (!detail) {
        detail = rawText.trim().replace(/\s+/g, ' ').slice(0, 200);
      }
    }
  } catch {
    // Unable to read error body — fall back to the status line.
  }

  const { status } = res;
  const code =
    status === 401 || status === 403
      ? 'invalid_key'
      : status === 429
        ? 'rate_limited'
        : 'provider_error';
  const base =
    code === 'invalid_key'
      ? t('ai.invalidKey', { provider })
      : code === 'rate_limited'
        ? t('ai.rateLimited', { provider })
        : t('ai.apiError', { provider, status: String(status) });

  const retryAfterHeader = res.headers?.get?.('retry-after');
  let retryAfterMs: number | undefined;
  if (retryAfterHeader) {
    const secs = Number(retryAfterHeader);
    if (Number.isFinite(secs) && secs > 0) {
      retryAfterMs = Math.ceil(secs * 1000);
    }
  }

  return new AiError(detail ? `${base}: ${detail}` : base, {
    code,
    // Surface an auth failure as 401 so the settings "Test key" button
    // can show "invalid key"; everything else is an upstream 502.
    status: code === 'invalid_key' ? 401 : 502,
    retryAfterMs,
  });
}

/**
 * Collapse consecutive same-role turns into one (joined with blank
 * lines). Anthropic requires strictly alternating roles; merging is
 * also harmless for OpenAI and keeps the transcript compact.
 */
export function mergeConsecutive(messages: ToolChatMessage[]): ToolChatMessage[] {
  const out: ToolChatMessage[] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (
      last &&
      m.role !== 'tool' &&
      last.role === m.role &&
      !(last.role === 'assistant' && last.toolCalls?.length) &&
      !(m.role === 'assistant' && m.toolCalls?.length) &&
      typeof last.content === 'string' &&
      typeof m.content === 'string'
    ) {
      last.content = `${last.content}\n\n${m.content}`;
    } else {
      out.push({ ...m });
    }
  }
  return out;
}

function sanitizeJsonSchema(schema: Record<string, unknown>): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const type = typeof schema.type === 'string' ? schema.type : 'object';
  const properties =
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? schema.properties
      : {};
  const out: Record<string, unknown> = { ...schema, type, properties };
  if (Array.isArray(schema.required)) {
    out.required = schema.required.filter((r): r is string => typeof r === 'string');
  }
  return out;
}

export function toOpenAiTools(tools?: ToolDefinition[]) {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: sanitizeJsonSchema(tool.parameters),
    },
  }));
}

export function toOpenAiMessages(
  systemPrompt: string,
  messages: ToolChatMessage[]
): Record<string, unknown>[] {
  const merged = mergeConsecutive(messages);
  const out: Record<string, unknown>[] = [{ role: 'system', content: systemPrompt }];
  for (const m of merged) {
    if (m.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: m.toolCallId,
        name: m.name,
        content: m.content,
      });
    } else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      out.push({
        role: 'assistant',
        content: m.content ?? null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: tc.arguments,
          },
        })),
      });
    } else {
      out.push({ role: m.role, content: m.content ?? '' });
    }
  }
  return out;
}

export interface RawOpenAiToolCall {
  id?: unknown;
  type?: unknown;
  function?: {
    name?: unknown;
    arguments?: unknown;
  };
}

export function parseOpenAiToolCalls(raw: RawOpenAiToolCall[] | undefined): ToolCall[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const calls: ToolCall[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const name = typeof item?.function?.name === 'string' ? item.function.name.trim() : '';
    if (!name) continue;
    const id = typeof item?.id === 'string' && item.id.trim() ? item.id : `call_${i}`;
    const rawArgs = item?.function?.arguments;
    const args =
      typeof rawArgs === 'string'
        ? rawArgs
        : rawArgs && typeof rawArgs === 'object'
          ? JSON.stringify(rawArgs)
          : '{}';
    calls.push({ id, name, arguments: args });
  }
  return calls;
}

export type { ChatMessage };
