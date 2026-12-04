import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import { logAiUsage } from './usage';

beforeEach(() => {
  h.query.mockReset();
});

describe('logAiUsage', () => {
  it('inserts a row mapping normalized usage to the log columns', async () => {
    h.query.mockResolvedValueOnce({ rows: [] });
    await logAiUsage({
      accountId: 'acct-1',
      conversationId: 'conv-1',
      mode: 'auto_reply',
      provider: 'anthropic',
      model: 'claude-x',
      usage: { promptTokens: 30, completionTokens: 6, totalTokens: 36 },
    });
    expect(h.query).toHaveBeenCalledTimes(1);
    const [sql, params] = h.query.mock.calls[0];
    expect(sql).toContain('INSERT INTO public.ai_usage_log');
    expect(params).toEqual([
      'acct-1',
      'conv-1',
      'auto_reply',
      'anthropic',
      'claude-x',
      30,
      6,
      36,
    ]);
  });

  it('is a no-op when the provider reported no usage', async () => {
    await logAiUsage({
      accountId: 'acct-1',
      conversationId: null,
      mode: 'draft',
      provider: 'openai',
      model: 'gpt-x',
      usage: null,
    });
    expect(h.query).not.toHaveBeenCalled();
  });

  it('never throws when the insert errors', async () => {
    h.query.mockRejectedValueOnce(new Error('boom'));
    await expect(
      logAiUsage({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        mode: 'draft',
        provider: 'openai',
        model: 'gpt-x',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      })
    ).resolves.toBeUndefined();
  });
});
