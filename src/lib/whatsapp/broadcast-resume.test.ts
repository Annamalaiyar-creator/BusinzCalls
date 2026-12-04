import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `decrypted:${v}`,
}));

import { BroadcastError } from './broadcast-core';
import {
  claimBroadcastDelivery,
  planBroadcastResume,
  releaseBroadcastDelivery,
  RESUME_MAX_PER_REQUEST,
} from './broadcast-resume';

beforeEach(() => {
  h.query.mockReset();
});

describe('claimBroadcastDelivery', () => {
  it('claims when the conditional UPDATE matched a row', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ id: 'bc-1' }] });
    const now = new Date('2026-08-11T12:00:00Z');
    const ok = await claimBroadcastDelivery('acct-1', 'bc-1', now);
    expect(ok).toBe(true);
    expect(h.query.mock.calls[0][1]).toEqual([
      'bc-1',
      'acct-1',
      '2026-08-11T12:00:00.000Z',
      '2026-08-11T11:30:00.000Z',
    ]);
  });

  it('refuses when another pass already holds the lock', async () => {
    h.query.mockResolvedValueOnce({ rows: [] });
    const ok = await claimBroadcastDelivery('acct-1', 'bc-1');
    expect(ok).toBe(false);
  });

  it('releases the delivery lock', async () => {
    h.query.mockResolvedValueOnce({ rows: [] });
    await releaseBroadcastDelivery('bc-1');
    expect(h.query.mock.calls[0][0]).toContain(
      'SET delivery_locked_at = NULL'
    );
    expect(h.query.mock.calls[0][1]).toEqual(['bc-1']);
  });
});

const BROADCAST = {
  id: 'bc-1',
  template_name: 'order_update',
  template_language: 'en_US',
};

const CONFIG = { phone_number_id: 'pn-1', access_token: 'tok' };

function setupPlanMocks(fx: {
  broadcast?: typeof BROADCAST | null;
  config?: typeof CONFIG | null;
  recipients?: { id: string; phone: string | null; template_params?: unknown }[];
  totalMatching?: number;
  templates?: Record<string, unknown>[];
}) {
  const failedUpdates: string[][] = [];
  const allRecipients = fx.recipients ?? [];
  h.query.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes('FROM public.broadcasts')) {
      return { rows: fx.broadcast ? [fx.broadcast] : [] };
    }
    if (sql.includes('FROM public.whatsapp_config')) {
      return { rows: fx.config ? [fx.config] : [] };
    }
    if (sql.includes('COUNT(*)::text AS cnt')) {
      return {
        rows: [{ cnt: String(fx.totalMatching ?? allRecipients.length) }],
      };
    }
    if (sql.includes('FROM public.broadcast_recipients')) {
      return { rows: allRecipients };
    }
    if (sql.includes('UPDATE public.broadcast_recipients')) {
      failedUpdates.push(params[0] as string[]);
      return { rows: [] };
    }
    if (sql.includes('FROM public.message_templates')) {
      return { rows: fx.templates ?? [] };
    }
    return { rows: [] };
  });
  return { failedUpdates };
}

describe('planBroadcastResume', () => {
  it('plans the outstanding recipients with their frozen params', async () => {
    setupPlanMocks({
      broadcast: BROADCAST,
      config: CONFIG,
      recipients: [
        { id: 'r1', phone: '+15551234567', template_params: ['A123', 'Friday'] },
        { id: 'r2', phone: '+15559876543', template_params: ['B456', 'Monday'] },
      ],
    });

    const { plan, remaining, unsendable } = await planBroadcastResume(
      'acct-1',
      'bc-1',
      'pending'
    );

    expect(plan.planned).toEqual([
      {
        recipientRowId: 'r1',
        phone: '15551234567',
        params: ['A123', 'Friday'],
      },
      {
        recipientRowId: 'r2',
        phone: '15559876543',
        params: ['B456', 'Monday'],
      },
    ]);
    expect(plan.accessToken).toBe('decrypted:tok');
    expect(remaining).toBe(0);
    expect(unsendable).toBe(0);
  });

  it('scopes to failed rows when retrying, and to both for "all"', async () => {
    setupPlanMocks({
      broadcast: BROADCAST,
      config: CONFIG,
      recipients: [{ id: 'r1', phone: '+15551234567', template_params: [] }],
    });
    await planBroadcastResume('acct-1', 'bc-1', 'failed');
    const failedCall = h.query.mock.calls.find(([s]) =>
      s.includes('FROM public.broadcast_recipients')
    );
    expect(failedCall?.[1][1]).toEqual(['failed']);

    h.query.mockClear();
    await planBroadcastResume('acct-1', 'bc-1', 'all');
    const allCall = h.query.mock.calls.find(([s]) =>
      s.includes('FROM public.broadcast_recipients')
    );
    expect(allCall?.[1][1]).toEqual(['pending', 'failed']);
  });

  it('treats a missing or malformed params column as no params', async () => {
    setupPlanMocks({
      broadcast: BROADCAST,
      config: CONFIG,
      recipients: [
        { id: 'r1', phone: '+15551234567', template_params: null },
        { id: 'r2', phone: '+15559876543', template_params: 'not-an-array' },
      ],
    });
    const { plan } = await planBroadcastResume('acct-1', 'bc-1', 'pending');
    expect(plan.planned.map((p) => p.params)).toEqual([[], []]);
  });

  it('fails unsendable rows up front so they stop blocking the status', async () => {
    const { failedUpdates } = setupPlanMocks({
      broadcast: BROADCAST,
      config: CONFIG,
      recipients: [
        { id: 'r1', phone: '+15551234567', template_params: [] },
        { id: 'r2', phone: null, template_params: [] },
        { id: 'r3', phone: 'nonsense', template_params: [] },
      ],
    });
    const { plan, unsendable } = await planBroadcastResume(
      'acct-1',
      'bc-1',
      'pending'
    );

    expect(unsendable).toBe(2);
    expect(failedUpdates[0]).toEqual(['r2', 'r3']);
    expect(plan.planned).toHaveLength(1);
  });

  it('caps one pass and reports the leftover', async () => {
    const many = Array.from({ length: RESUME_MAX_PER_REQUEST + 25 }, (_, i) => ({
      id: `r${i}`,
      phone: '+1555000' + String(i).padStart(4, '0'),
      template_params: [],
    }));
    setupPlanMocks({
      broadcast: BROADCAST,
      config: CONFIG,
      recipients: many,
    });
    const { plan, remaining } = await planBroadcastResume(
      'acct-1',
      'bc-1',
      'pending'
    );
    expect(plan.planned).toHaveLength(RESUME_MAX_PER_REQUEST);
    expect(remaining).toBe(25);
  });

  it('404s a broadcast that is not on this account', async () => {
    setupPlanMocks({ broadcast: null });
    await expect(
      planBroadcastResume('acct-1', 'bc-1', 'pending')
    ).rejects.toMatchObject({ status: 404 });
  });

  it('refuses when there is nothing outstanding', async () => {
    setupPlanMocks({
      broadcast: BROADCAST,
      config: CONFIG,
      recipients: [],
    });
    await expect(
      planBroadcastResume('acct-1', 'bc-1', 'failed')
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('resolves the template row for header + button components', async () => {
    setupPlanMocks({
      broadcast: { ...BROADCAST, template_language: 'en_US' },
      config: CONFIG,
      recipients: [{ id: 'r1', phone: '+15551234567', template_params: [] }],
      templates: [
        {
          id: 'tpl-1',
          user_id: 'u-1',
          name: 'order_update',
          language: 'en',
          body_text: 'Your order {{1}} ships on {{2}}',
        },
      ],
    });
    const { plan } = await planBroadcastResume('acct-1', 'bc-1', 'pending');
    expect(plan.templateRow?.language).toBe('en');
  });
});
