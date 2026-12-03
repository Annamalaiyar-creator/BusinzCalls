import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ config: null as unknown, deny: false }));

vi.mock('@/lib/auth/account', async (orig) => {
  const mod = await orig<typeof import('@/lib/auth/account')>();
  return {
    ...mod,
    requireRole: async () => {
      if (h.deny) throw new mod.ForbiddenError('no');
      return { supabase: {}, accountId: 'a', userId: 'u' };
    },
  };
});
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: async () => h.config }));
vi.mock('@/lib/ai/knowledge', () => ({ retrieveKnowledge: async () => [] }));

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { POST } from './route';

const fetchMock = vi.fn();
const sse = (...events: unknown[]) =>
  new Response(
    events.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join('') +
      'data: [DONE]\n\n'
  );
const openai = (content: string) => ({ choices: [{ delta: { content } }] });
const ask = (
  messages: unknown = [{ role: 'user', content: 'Hi' }],
  extra: object = {}
) =>
  POST(
    new Request('https://app.test', {
      method: 'POST',
      body: JSON.stringify({ messages, ...extra }),
    })
  );
const events = async (res: Response) =>
  (await res.text())
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));

beforeEach(() => {
  __resetRateLimitForTests();
  h.deny = false;
  h.config = {
    provider: 'openai',
    model: 'm',
    apiKey: 'k',
    systemPrompt: null,
  };
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('POST /api/ai/voice-test', () => {
  it('streams spoken text and hides thinking', async () => {
    fetchMock.mockResolvedValue(
      sse(
        { choices: [{ delta: { reasoning: 'hmm' } }] },
        openai('Hel'),
        openai('lo.')
      )
    );
    const out = await events(await ask());
    expect(
      out
        .filter((e) => e.type === 'text')
        .map((e) => e.text)
        .join('')
    ).toBe('Hello.');
    expect(out.at(-1)).toMatchObject({
      type: 'done',
      thought: true,
      handoff: false,
    });
    expect(JSON.stringify(out)).not.toContain('hmm');
  });

  it('reads Anthropic streams', async () => {
    h.config = { ...(h.config as object), provider: 'anthropic' };
    fetchMock.mockResolvedValue(
      sse(
        {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'Hi.' },
        },
        { type: 'message_stop' }
      )
    );
    const out = await events(await ask());
    expect(out[1]).toEqual({ type: 'text', text: 'Hi.' });
  });

  it('reports a handoff without speaking the marker', async () => {
    fetchMock.mockResolvedValue(sse(openai('[[HAND'), openai('OFF]]')));
    const out = await events(await ask());
    expect(out.some((e) => e.type === 'text')).toBe(false);
    expect(out.at(-1)).toMatchObject({ type: 'done', handoff: true });
  });

  it('reports provider failures and empty replies', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: 'bad' }, { status: 401 })
    );
    expect((await events(await ask())).at(-1).type).toBe('error');
    fetchMock.mockResolvedValueOnce(sse());
    expect((await events(await ask())).at(-1).type).toBe('error');
  });

  it('refuses private provider URLs', async () => {
    h.config = {
      ...(h.config as object),
      provider: 'openai_compatible',
      baseUrl: 'https://169.254.169.254',
    };
    expect((await events(await ask())).at(-1).type).toBe('error');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('can use the local model with no setup, at a fixed host and model', async () => {
    vi.stubEnv('AI_PROVIDER_ALLOWED_PRIVATE_HOSTS', 'localhost');
    h.config = null;
    fetchMock.mockResolvedValue(sse(openai('Hi.')));
    await events(
      await ask(undefined, {
        local: true,
        model: 'other:cloud',
        base_url: 'https://evil.example',
      })
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:11434/v1/chat/completions');
    expect(JSON.parse(init.body).model).toBe('qwen2.5:7b');
    vi.unstubAllEnvs();
  });

  it('warms up only the local model', async () => {
    vi.stubEnv('AI_PROVIDER_ALLOWED_PRIVATE_HOSTS', 'localhost');
    fetchMock.mockResolvedValue(sse(openai('Hi.')));
    expect((await ask(undefined, { local: true, warm: true })).status).toBe(
      204
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('localhost:11434');
    // Without the local flag it is an ordinary question, never a warm-up.
    expect((await ask([], { warm: true })).status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  });

  it('keeps the saved key away from the local model', async () => {
    vi.stubEnv('AI_PROVIDER_ALLOWED_PRIVATE_HOSTS', 'localhost');
    fetchMock.mockResolvedValue(sse(openai('Hi.')));
    await events(await ask(undefined, { local: true }));
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(
      'Bearer ollama'
    );
    vi.unstubAllEnvs();
  });

  it('refuses the local model unless localhost is allow-listed', async () => {
    vi.stubEnv('AI_PROVIDER_ALLOWED_PRIVATE_HOSTS', '');
    const out = await events(await ask(undefined, { local: true }));
    expect(out.at(-1).type).toBe('error');
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('rejects viewers, bad input and a missing agent', async () => {
    expect((await ask([null, { role: 'system', content: 'x' }])).status).toBe(
      400
    );
    h.config = null;
    expect((await ask()).status).toBe(400);
    h.deny = true;
    expect((await ask()).status).toBe(403);
  });

  it('answers from the details given, calmly on the local model only', async () => {
    vi.stubEnv('AI_PROVIDER_ALLOWED_PRIVATE_HOSTS', 'localhost');
    fetchMock.mockImplementation(async () => sse(openai('Hi.')));
    const extra = { business_info: 'Open 9 to 5.' };
    await events(await ask(undefined, { ...extra, local: true }));
    await events(await ask(undefined, extra));
    const [local, hosted] = fetchMock.mock.calls.map((c) =>
      JSON.parse(c[1].body)
    );
    expect(local.messages[0].content).toContain('Open 9 to 5.');
    expect(local.temperature).toBe(0.1);
    expect(hosted.messages[0].content).toContain('Open 9 to 5.');
    expect(hosted.temperature).toBeUndefined();
    vi.unstubAllEnvs();
  });
});
