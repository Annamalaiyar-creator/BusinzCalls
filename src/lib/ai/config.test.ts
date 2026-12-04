import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

// decrypt is identity in tests so we don't depend on real ciphertext.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `plain:${v}`,
}));

import { loadAiConfig } from './config';

const ROW = {
  provider: 'openai',
  model: 'gpt-x',
  base_url: null,
  api_key: 'enc-key',
  system_prompt: null,
  is_active: false,
  auto_reply_enabled: false,
  auto_reply_max_per_conversation: 3,
  embeddings_api_key: null,
};

beforeEach(() => {
  h.query.mockReset();
});

describe('loadAiConfig requireActive', () => {
  it('returns null for an inactive config by default', async () => {
    h.query.mockResolvedValueOnce({ rows: [ROW] });
    expect(await loadAiConfig('acct')).toBeNull();
  });

  it('returns the config when requireActive is false (Playground path)', async () => {
    h.query.mockResolvedValueOnce({ rows: [ROW] });
    const config = await loadAiConfig('acct', { requireActive: false });
    expect(config).not.toBeNull();
    expect(config!.provider).toBe('openai');
    expect(config!.baseUrl).toBeNull();
    expect(config!.apiKey).toBe('plain:enc-key');
  });

  it('returns null when there is no row', async () => {
    h.query.mockResolvedValueOnce({ rows: [] });
    expect(await loadAiConfig('acct', { requireActive: false })).toBeNull();
  });
});
