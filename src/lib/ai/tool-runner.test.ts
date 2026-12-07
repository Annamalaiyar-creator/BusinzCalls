import { describe, expect, it, vi, afterEach } from 'vitest';

vi.mock('@/lib/webhooks/ssrf', () => ({
  isDeliverableUrl: vi.fn(async () => true),
}));

import {
  parseOpenAiToolCalls,
  toOpenAiMessages,
  toOpenAiTools,
} from './providers/shared';
import { generateOpenAiCompatible } from './providers/openai-compatible';

describe('OpenAI-compatible native tool calling', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('builds valid OpenAI function tool definitions and multi-step tool messages', () => {
    const tools = toOpenAiTools([
      {
        name: 'search_product',
        description: 'Search products',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      },
    ]);
    expect(tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'search_product',
          description: 'Search products',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
        },
      },
    ]);

    const msgs = toOpenAiMessages('System prompt', [
      { role: 'user', content: 'Do you have 100mm mini rail?' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [{ id: 'call_1', name: 'search_product', arguments: '{"query":"100mm"}' }],
      },
      {
        role: 'tool',
        toolCallId: 'call_1',
        name: 'search_product',
        content: '{"status":"ok","data":[{"code":"TEST-MR100"}]}',
      },
    ]);

    expect(msgs).toEqual([
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Do you have 100mm mini rail?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'search_product', arguments: '{"query":"100mm"}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_1',
        name: 'search_product',
        content: '{"status":"ok","data":[{"code":"TEST-MR100"}]}',
      },
    ]);
  });

  it('sends tools, tool_choice=auto, and parallel_tool_calls=false when tools are provided', async () => {
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = vi.fn(async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call_abc',
                    type: 'function',
                    function: { name: 'search_product', arguments: '{"query":"solar"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const res = await generateOpenAiCompatible({
      apiKey: 'test-key',
      model: 'openai/gpt-oss-20b',
      baseUrl: 'https://api.groq.com/openai/v1',
      systemPrompt: 'You are helpful.',
      messages: [{ role: 'user', content: 'What solar products?' }],
      timeoutMs: 5000,
      tools: [
        {
          name: 'search_product',
          description: 'Search products',
          parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        },
      ],
      toolChoice: 'auto',
      parallelToolCalls: false,
    });

    expect(capturedBody.tool_choice).toBe('auto');
    expect(capturedBody.parallel_tool_calls).toBe(false);
    expect(Array.isArray(capturedBody.tools)).toBe(true);
    expect(res.toolCalls).toEqual([
      { id: 'call_abc', name: 'search_product', arguments: '{"query":"solar"}' },
    ]);
  });

  it('omits tools, tool_choice, and parallel_tool_calls when no tools are provided', async () => {
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = vi.fn(async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Hello!' } }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const res = await generateOpenAiCompatible({
      apiKey: 'test-key',
      model: 'openai/gpt-oss-20b',
      baseUrl: 'https://api.groq.com/openai/v1',
      systemPrompt: 'You are helpful.',
      messages: [{ role: 'user', content: 'Hi' }],
      timeoutMs: 5000,
    });

    expect(capturedBody.tools).toBeUndefined();
    expect(capturedBody.tool_choice).toBeUndefined();
    expect(capturedBody.parallel_tool_calls).toBeUndefined();
    expect(res.text).toBe('Hello!');
  });

  it('parses malformed or object tool arguments safely', () => {
    const parsed = parseOpenAiToolCalls([
      { id: '1', function: { name: 'check_stock', arguments: { code: 'AC(1-5)' } } },
    ]);
    expect(parsed).toEqual([
      { id: '1', name: 'check_stock', arguments: '{"code":"AC(1-5)"}' },
    ]);
  });
});
