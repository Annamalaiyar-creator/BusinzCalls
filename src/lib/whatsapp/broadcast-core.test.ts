import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
  withTenantTransaction: vi.fn(),
  findOrCreateContact: vi.fn(async () => ({ id: 'c1' })),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
  withTenantTransaction: h.withTenantTransaction,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'plain-access-token',
}));

vi.mock('@/lib/api/v1/contacts', () => ({
  findOrCreateContact: h.findOrCreateContact,
}));

import {
  createBroadcast,
  finalizeBroadcastStatus,
  BroadcastError,
} from './broadcast-core';

beforeEach(() => {
  h.query.mockReset();
  h.withTenantTransaction.mockReset();
  h.findOrCreateContact.mockReset();
  h.findOrCreateContact.mockResolvedValue({ id: 'c1' });
});

describe('createBroadcast validation', () => {
  it('rejects a missing template_name', async () => {
    await expect(
      createBroadcast('acc', 'user', {
        templateName: '',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  it('rejects an empty recipient list', async () => {
    await expect(
      createBroadcast('acc', 'user', {
        templateName: 'promo',
        recipients: [],
      })
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('rejects more than 1000 recipients', async () => {
    const recipients = Array.from({ length: 1001 }, () => ({
      to: '+14155550123',
    }));
    await expect(
      createBroadcast('acc', 'user', { templateName: 'promo', recipients })
    ).rejects.toMatchObject({ status: 400 });
  });
});

function setupCreateBroadcastMocks(txImpl?: (sql: string) => unknown) {
  h.query.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM public.whatsapp_config')) {
      return {
        rows: [{ phone_number_id: 'pn-1', access_token: 'enc' }],
      };
    }
    if (sql.includes('FROM public.message_templates')) {
      return { rows: [] };
    }
    return { rows: [] };
  });

  const txCalls: { sql: string; params: unknown[] }[] = [];
  h.withTenantTransaction.mockImplementation(
    async (_ctx: unknown, fn: (client: { query: typeof h.query }) => Promise<unknown>) => {
      const client = {
        query: vi.fn(async (sql: string, params: unknown[]) => {
          txCalls.push({ sql, params });
          if (txImpl) return txImpl(sql);
          if (sql.includes('INSERT INTO public.broadcasts')) {
            return { rows: [{ id: 'b-1' }] };
          }
          if (sql.includes('INSERT INTO public.broadcast_recipients')) {
            return { rows: [{ id: 'r-1' }] };
          }
          return { rows: [] };
        }),
      };
      return fn(client as unknown as { query: typeof h.query });
    }
  );
  return { txCalls };
}

describe('createBroadcast recipient validation (#586)', () => {
  it('counts a recipient without a leading + as rejected instead of sending it abroad', async () => {
    setupCreateBroadcastMocks();

    const plan = await createBroadcast('acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '4155551212' },
        { to: '14155550123' },
        { to: '+14155550123' },
      ],
    });

    expect(plan.rejected).toBe(2);
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: [] },
    ]);
  });

  it('counts recipients that resolve to an already-listed contact as duplicates', async () => {
    setupCreateBroadcastMocks();

    const plan = await createBroadcast('acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '+14155550123', params: ['first'] },
        { to: '+1 415 555 0123', params: ['second'] },
        { to: 'invalid' },
      ],
    });

    expect(plan.rejected).toBe(1);
    expect(plan.duplicates).toBe(1);
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: ['first'] },
    ]);
  });

  it('fails the whole request when no recipient carries a country code', async () => {
    setupCreateBroadcastMocks();
    await expect(
      createBroadcast('acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '4155551212' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    expect(h.withTenantTransaction).not.toHaveBeenCalled();
  });
});

describe('createBroadcast atomicity (#370)', () => {
  it('creates parent + recipients inside a single tenant transaction', async () => {
    const { txCalls } = setupCreateBroadcastMocks();

    const plan = await createBroadcast('acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123', params: ['Ann'] }],
    });

    expect(h.withTenantTransaction).toHaveBeenCalledTimes(1);
    expect(txCalls[0].sql).toContain('INSERT INTO public.broadcasts');
    expect(txCalls[1].sql).toContain('INSERT INTO public.broadcast_recipients');
    expect(plan.broadcastId).toBe('b-1');
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: ['Ann'] },
    ]);
  });

  it('throws when the transaction fails', async () => {
    setupCreateBroadcastMocks((sql) => {
      if (sql.includes('INSERT INTO public.broadcast_recipients')) {
        throw new Error('recipient insert failed');
      }
      return { rows: [{ id: 'b-1' }] };
    });

    await expect(
      createBroadcast('acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toThrow('Failed to create broadcast');
  });
});

describe('finalizeBroadcastStatus', () => {
  it('leaves a capped pass in "sending" while recipients are still pending', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [
          {
            total: '1025',
            pending: '25',
            sent: '1000',
            delivered: '0',
            read: '0',
            replied: '0',
            failed: '0',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    await finalizeBroadcastStatus('b-1');
    expect(h.query).toHaveBeenCalledTimes(2);
    expect(h.query.mock.calls[1][0]).not.toContain('status = $2');
  });

  it('marks a fully-failed broadcast failed', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [
          {
            total: '10',
            pending: '0',
            sent: '0',
            delivered: '0',
            read: '0',
            replied: '0',
            failed: '10',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    await finalizeBroadcastStatus('b-1');
    expect(h.query.mock.calls[1][1]).toEqual(['b-1', 'failed', 0, 0, 0, 0, 10]);
  });

  it('marks a partially-failed broadcast sent', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [
          {
            total: '10',
            pending: '0',
            sent: '7',
            delivered: '0',
            read: '0',
            replied: '0',
            failed: '3',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    await finalizeBroadcastStatus('b-1');
    expect(h.query.mock.calls[1][1]).toEqual(['b-1', 'sent', 7, 0, 0, 0, 3]);
  });

  it('does not condemn a campaign whose resume pass sent nothing new', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [
          {
            total: '1000',
            pending: '0',
            sent: '800',
            delivered: '0',
            read: '0',
            replied: '0',
            failed: '200',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    await finalizeBroadcastStatus('b-1');
    expect(h.query.mock.calls[1][1]).toEqual(['b-1', 'sent', 800, 0, 0, 0, 200]);
  });
});
