import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (s: string) => s,
  encrypt: (s: string) => s,
}));

vi.mock('@/lib/webhooks/ssrf', () => ({
  isDeliverableUrl: vi.fn(async () => true),
}));

import { dispatchWebhookEvent, MAX_CONSECUTIVE_FAILURES } from './deliver';
import { isDeliverableUrl } from './ssrf';

beforeEach(() => {
  h.query.mockReset();
  vi.mocked(isDeliverableUrl).mockResolvedValue(true);
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

describe('dispatchWebhookEvent', () => {
  it('signs + POSTs (no redirect follow) and resets failure_count on success', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [{ id: 'a', url: 'https://a.test/hook', secret: 's1' }],
      })
      .mockResolvedValue({ rows: [] });
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.stubGlobal('fetch', fetchMock);

    await dispatchWebhookEvent('acct-1', 'message.received', { x: 1 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe('https://a.test/hook');
    expect(opts.redirect).toBe('manual');
    expect(opts.headers['X-Wacrm-Event']).toBe('message.received');
    expect(opts.headers['X-Wacrm-Signature']).toMatch(
      /^t=\d+,v1=[0-9a-f]{64}$/
    );
    expect(JSON.parse(opts.body).id).toMatch(/[0-9a-f-]{36}/);
    expect(h.query.mock.calls[1][0]).toContain('failure_count = 0');
    expect(h.query.mock.calls[1][1]).toEqual(['a']);
  });

  it('records atomic failure increment when the endpoint errors', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [{ id: 'b', url: 'https://b.test/hook', secret: 's2' }],
      })
      .mockResolvedValue({ rows: [] });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 500 } as Response)
    );

    await dispatchWebhookEvent('acct-1', 'message.received', {});

    expect(h.query.mock.calls[1][0]).toContain('failure_count = failure_count + 1');
    expect(h.query.mock.calls[1][1]).toEqual(['b', MAX_CONSECUTIVE_FAILURES]);
  });

  it('blocks a non-public target (SSRF guard) without fetching', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [{ id: 'c', url: 'http://127.0.0.1/hook', secret: 's3' }],
      })
      .mockResolvedValue({ rows: [] });
    vi.mocked(isDeliverableUrl).mockResolvedValue(false);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await dispatchWebhookEvent('acct-1', 'message.received', {});

    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.query.mock.calls[1][0]).toContain('failure_count = failure_count + 1');
  });
});
