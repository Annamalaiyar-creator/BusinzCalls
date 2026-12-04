import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import { buildConversationContext } from './context';

beforeEach(() => {
  h.query.mockReset();
});

describe('buildConversationContext', () => {
  it('maps sender_type to role and returns chronological order', async () => {
    // DB returns newest-first (created_at DESC); the fn reverses it.
    h.query.mockResolvedValueOnce({
      rows: [
        { sender_type: 'customer', content_text: 'third' },
        { sender_type: 'agent', content_text: 'second' },
        { sender_type: 'customer', content_text: 'first' },
      ],
    });
    const out = await buildConversationContext('conv-1');
    expect(out).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ]);
  });

  it('treats bot messages as assistant', async () => {
    h.query.mockResolvedValueOnce({
      rows: [{ sender_type: 'bot', content_text: 'auto reply' }],
    });
    const out = await buildConversationContext('conv-1');
    expect(out).toEqual([{ role: 'assistant', content: 'auto reply' }]);
  });

  it('drops empty / whitespace-only messages', async () => {
    h.query.mockResolvedValueOnce({
      rows: [
        { sender_type: 'customer', content_text: '   ' },
        { sender_type: 'customer', content_text: null },
        { sender_type: 'customer', content_text: 'real' },
      ],
    });
    const out = await buildConversationContext('conv-1');
    expect(out).toEqual([{ role: 'user', content: 'real' }]);
  });
});
