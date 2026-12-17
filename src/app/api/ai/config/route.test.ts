import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  stored: null as Record<string, unknown> | null,
  validateCalls: [] as {
    provider: string;
    apiKey: string;
    baseUrl: string | null;
  }[],
  updates: [] as { sql: string; params: unknown[] }[],
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock('@/lib/auth/account', () => {
  const getCurrentAccount = async () => {
    throw new Error('not used');
  };
  const requireRole = async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
  });
  return {
    getCurrentAccount,
    requireRole,
    withAccountContext: async <T>(fn: (ctx: unknown) => Promise<T>) =>
      fn(await getCurrentAccount()),
    withRole: async <T>(_min: string, fn: (ctx: unknown) => Promise<T>) =>
      fn(await requireRole()),
    withPermission: async <T>(_perm: string, fn: (ctx: unknown) => Promise<T>) =>
      fn(await requireRole()),
    toErrorResponse: (err: unknown) => ({
      body: { error: err instanceof Error ? err.message : 'error' },
      status: 403,
    }),
  };
});

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (value: string) => `plain:${value}`,
  encrypt: (value: string) => `enc:${value}`,
}));

vi.mock('@/lib/ai/validate', () => ({
  validateAiCredentials: async (cfg: {
    provider: string;
    apiKey: string;
    baseUrl: string | null;
  }) => {
    h.validateCalls.push({
      provider: cfg.provider,
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
    });
  },
}));

vi.mock('@/lib/ai/embeddings', () => ({
  embedTexts: async () => [],
}));

import { POST } from './route';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

function post(body: Record<string, unknown>) {
  return POST(
    new Request('http://t/api/ai/config', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  ) as unknown as Promise<{ status: number; body: Record<string, unknown> }>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  h.validateCalls = [];
  h.updates = [];
  h.query.mockReset();
  h.query.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes('FROM public.ai_configs')) {
      return { rows: h.stored ? [h.stored] : [] };
    }
    if (sql.includes('UPDATE public.ai_configs') || sql.includes('INSERT INTO public.ai_configs')) {
      h.updates.push({ sql, params });
      return { rows: [{ id: 'cfg-1' }] };
    }
    return { rows: [] };
  });
  h.stored = {
    id: 'cfg-1',
    provider: 'openai_compatible',
    model: 'm',
    base_url: 'https://8.8.8.8/v1',
    api_key: 'enc-key',
  };
});

describe('POST /api/ai/config stored key reuse', () => {
  it('keeps the stored key when only non-credential fields change', async () => {
    const res = await post({
      provider: 'openai_compatible',
      model: 'm',
      base_url: 'https://8.8.8.8/v1',
      system_prompt: 'Be brief',
    });
    expect(res.status).toBe(200);
    expect(h.validateCalls).toHaveLength(0);
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]).not.toHaveProperty('api_key');
  });

  it('reuses the stored key when the model changes on the same endpoint', async () => {
    const res = await post({
      provider: 'openai_compatible',
      model: 'm2',
      base_url: 'https://8.8.8.8/v1/',
    });
    expect(res.status).toBe(200);
    expect(h.validateCalls).toEqual([
      {
        provider: 'openai_compatible',
        apiKey: 'plain:enc-key',
        baseUrl: 'https://8.8.8.8/v1/',
      },
    ]);
  });

  it('refuses to move the stored key to a new base URL', async () => {
    const res = await post({
      provider: 'openai_compatible',
      model: 'm',
      base_url: 'https://1.1.1.1/v1',
    });
    expect(res.status).toBe(400);
    expect(h.validateCalls).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
  });

  it('refuses to move the stored key to a new provider', async () => {
    const res = await post({ provider: 'anthropic', model: 'claude' });
    expect(res.status).toBe(400);
    expect(h.validateCalls).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
  });

  it('saves a new base URL together with a freshly entered key', async () => {
    const res = await post({
      provider: 'openai_compatible',
      model: 'm',
      base_url: 'https://1.1.1.1/v1',
      api_key: 'new-key',
    });
    expect(res.status).toBe(200);
    expect(h.validateCalls).toEqual([
      {
        provider: 'openai_compatible',
        apiKey: 'new-key',
        baseUrl: 'https://1.1.1.1/v1',
      },
    ]);
    expect(h.updates[0].params).toContain('https://1.1.1.1/v1');
    expect(h.updates[0].params).toContain('enc:new-key');
  });
});
