import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import {
  BROADCAST_REPLY_WINDOW_MS,
  applyBroadcastRecipientStatus,
  flagBroadcastReply,
  isReplyAttributable,
} from './broadcast-recipient-webhook';

const NOW = new Date('2026-10-16T12:00:00.000Z');
const hoursAgo = (hCount: number) =>
  new Date(NOW.getTime() - hCount * 60 * 60 * 1000).toISOString();

beforeEach(() => {
  h.query.mockReset();
});

describe('applyBroadcastRecipientStatus', () => {
  const event = (status: string) => ({
    whatsappMessageId: 'wamid.1',
    status,
    occurredAt: '2026-10-16T11:00:00.000Z',
    failure: null,
  });

  it('only updates rows whose current status may precede the incoming one', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ id: 'r1' }] });
    await expect(applyBroadcastRecipientStatus(event('read'))).resolves.toBe(
      'updated'
    );
    const [sql, params] = h.query.mock.calls[0];
    expect(sql).toContain('UPDATE public.broadcast_recipients');
    expect(sql).toContain('status = ANY(');
    expect(params).toEqual([
      'read',
      '2026-10-16T11:00:00.000Z',
      'wamid.1',
      ['pending', 'sent', 'delivered'],
    ]);
  });

  it('is a no-op when a concurrent webhook already advanced the row', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [{ id: 'r1' }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(applyBroadcastRecipientStatus(event('read'))).resolves.toBe(
      'updated'
    );
    await expect(
      applyBroadcastRecipientStatus(event('delivered'))
    ).resolves.toBe('skipped');
  });

  it('refuses failed once the recipient was delivered', async () => {
    h.query.mockResolvedValueOnce({ rows: [] });
    await expect(
      applyBroadcastRecipientStatus({
        ...event('failed'),
        failure: { code: 131049, title: 'Blocked', details: 'ecosystem' },
      })
    ).resolves.toBe('skipped');
    const [, params] = h.query.mock.calls[0];
    expect(params).toContain('[131049] Blocked: ecosystem');
    expect(params).toContainEqual(['pending', 'sent']);
  });

  it('skips unknown statuses without touching the database', async () => {
    await expect(applyBroadcastRecipientStatus(event('deleted'))).resolves.toBe(
      'skipped'
    );
    expect(h.query).not.toHaveBeenCalled();
  });

  it('reports a database error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.query.mockRejectedValueOnce(new Error('db down'));
    await expect(applyBroadcastRecipientStatus(event('sent'))).resolves.toBe(
      'error'
    );
    error.mockRestore();
  });
});

describe('isReplyAttributable', () => {
  it('accepts a sent, delivered or read row inside the reply window', () => {
    for (const status of ['sent', 'delivered', 'read']) {
      expect(
        isReplyAttributable({ id: 'r', status, sent_at: hoursAgo(2) }, NOW)
      ).toBe(true);
    }
  });

  it('rejects a row already replied, failed, or never sent', () => {
    expect(
      isReplyAttributable(
        { id: 'r', status: 'replied', sent_at: hoursAgo(2) },
        NOW
      )
    ).toBe(false);
    expect(
      isReplyAttributable(
        { id: 'r', status: 'failed', sent_at: hoursAgo(2) },
        NOW
      )
    ).toBe(false);
    expect(
      isReplyAttributable({ id: 'r', status: 'pending', sent_at: null }, NOW)
    ).toBe(false);
  });

  it('rejects a row sent before the reply window', () => {
    const justOutside = new Date(
      NOW.getTime() - BROADCAST_REPLY_WINDOW_MS - 1
    ).toISOString();
    expect(
      isReplyAttributable(
        { id: 'r', status: 'read', sent_at: justOutside },
        NOW
      )
    ).toBe(false);
  });
});

describe('flagBroadcastReply', () => {
  it('looks up only the most recent recipient row for the contact in the account', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [{ id: 'r1', status: 'read', sent_at: hoursAgo(1) }],
      })
      .mockResolvedValueOnce({ rows: [{ id: 'r1' }] });
    await expect(
      flagBroadcastReply('acc-1', 'contact-1', NOW)
    ).resolves.toBe('updated');
    expect(h.query.mock.calls[0][1]).toEqual(['contact-1', 'acc-1']);
    expect(h.query.mock.calls[1][1]).toEqual([
      NOW.toISOString(),
      'r1',
      ['pending', 'sent', 'delivered', 'read'],
    ]);
  });

  it('ignores a reply to a broadcast sent outside the window', async () => {
    h.query.mockResolvedValueOnce({
      rows: [{ id: 'r1', status: 'delivered', sent_at: hoursAgo(24 * 8) }],
    });
    await expect(
      flagBroadcastReply('acc-1', 'contact-1', NOW)
    ).resolves.toBe('skipped');
    expect(h.query).toHaveBeenCalledTimes(1);
  });
});
