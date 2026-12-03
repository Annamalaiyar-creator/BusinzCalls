import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  updates: [] as Record<string, unknown>[],
  roles: [] as string[],
  rpc: vi.fn(),
  contact: null as Record<string, unknown> | null,
  call: vi.fn(),
}));

function builder(table: string) {
  const b: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'order']) b[m] = () => b;
  b.update = (v: Record<string, unknown>) => (h.updates.push(v), b);
  b.insert = async () => ({ error: null });
  b.maybeSingle = async () => ({
    data: table === 'contacts' ? h.contact : h.row,
    error: null,
  });
  b.single = b.maybeSingle;
  return b;
}

vi.mock('@/lib/auth/account', async (orig) => ({
  ...(await orig<typeof import('@/lib/auth/account')>()),
  requireRole: async (role: string) => {
    h.roles.push(role);
    return {
      supabase: { from: builder, rpc: h.rpc },
      accountId: 'acct',
      userId: 'user',
    };
  },
}));
vi.mock('@/lib/whatsapp/encryption', () => ({
  encrypt: (v: string) => v,
  decrypt: (v: string) => v,
}));
vi.mock('@/lib/voice/twilio', async (orig) => ({
  ...(await orig<typeof import('@/lib/voice/twilio')>()),
  twilioConfigured: () => true,
  makeOutboundCall: h.call,
}));

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { POST as testIntegration } from './[id]/test/route';
import { PUT as updateIntegration } from './[id]/route';
import { PUT as putMappings } from './[id]/mappings/route';
import { POST as listModels } from '../ai/models/route';
import { POST as placeCall } from '../voice/call/route';

const ctx = { params: Promise.resolve({ id: 'i1' }) };
const req = (body: unknown) =>
  new Request('https://app.test', {
    method: 'POST',
    body: JSON.stringify(body),
  });
const fetchMock = vi.fn();

beforeEach(() => {
  __resetRateLimitForTests();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('AI_PROVIDER_ALLOWED_PRIVATE_HOSTS', '');
  fetchMock.mockReset().mockResolvedValue(new Response('{}'));
  h.rpc.mockReset().mockResolvedValue({ error: null });
  h.call.mockReset().mockResolvedValue({ sid: 'CA1', status: 'queued' });
  h.updates = [];
  h.roles = [];
  h.contact = null;
  h.row = { base_url: 'https://1.1.1.1', auth_type: 'none', credentials: null };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('integration test route', () => {
  it.each(['https://127.0.0.1', 'https://169.254.169.254', 'http://1.1.1.1'])(
    'never fetches %s',
    async (base_url) => {
      h.row.base_url = base_url;
      const res = await testIntegration(req({}), ctx);
      expect((await res.json()).ok).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('fetches a public URL without following redirects', async () => {
    const res = await testIntegration(req({}), ctx);
    expect((await res.json()).ok).toBe(true);
    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual');
  });
});

describe('integration update', () => {
  it('drops stored credentials when the destination changes', async () => {
    await updateIntegration(req({ base_url: 'https://other.example' }), ctx);
    expect(h.updates[0].credentials).toBeNull();
  });

  it('keeps stored credentials on an unrelated edit', async () => {
    await updateIntegration(req({ name: 'New' }), ctx);
    expect(h.updates[0]).not.toHaveProperty('credentials');
  });
});

describe('mappings', () => {
  it('replaces through the transactional function', async () => {
    const mappings = [{ internal_field: 'name', external_field: 'Name' }];
    expect((await putMappings(req({ mappings }), ctx)).status).toBe(200);
    expect(h.rpc.mock.calls[0][0]).toBe('replace_integration_mappings');
  });

  it('rejects bad rows before writing', async () => {
    expect((await putMappings(req({ mappings: [null] }), ctx)).status).toBe(
      400
    );
    expect(h.rpc).not.toHaveBeenCalled();
  });
});

describe('AI model list', () => {
  it.each([
    { provider: 'custom', base_url: 'https://169.254.169.254' },
    { provider: 'ollama' },
  ])('is admin-only and never fetches private hosts: %o', async (body) => {
    await listModels(req(body));
    expect(h.roles).toEqual(['admin']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows an operator-allow-listed Ollama host', async () => {
    vi.stubEnv('AI_PROVIDER_ALLOWED_PRIVATE_HOSTS', 'localhost');
    await listModels(req({ provider: 'ollama' }));
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'http://localhost:11434/api/tags'
    );
  });
});

describe('voice call', () => {
  const call = (extra = {}) =>
    placeCall(req({ contact_id: 'c1', message: 'Hi', ...extra }));

  it('dials the saved number, ignoring a caller-supplied one', async () => {
    h.contact = { id: 'c1', phone: '14155550101' };
    expect((await call({ to: '+19005550000' })).status).toBe(200);
    expect(h.call.mock.calls[0][0].to).toBe('+14155550101');
  });

  it('refuses unknown contacts and TwiML in voice', async () => {
    expect((await call()).status).toBe(404);
    h.contact = { id: 'c1', phone: '14155550101' };
    const voice = 'a"/><Dial>+19005550000</Dial><Say voice="a';
    expect((await call({ voice })).status).toBe(400);
    expect(h.call).not.toHaveBeenCalled();
  });

  it('limits calls per user', async () => {
    h.contact = { id: 'c1', phone: '14155550101' };
    for (let i = 0; i < 5; i++) expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(429);
  });
});
