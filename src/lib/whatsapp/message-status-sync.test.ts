import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import {
  applyMessageStatus,
  applyPendingMessageStatuses,
  type IncomingMessageStatus,
} from './message-status-sync';

const status = (
  overrides: Partial<IncomingMessageStatus> = {}
): IncomingMessageStatus => ({
  wamid: 'wamid.1',
  status: 'delivered',
  failure: null,
  statusAt: '2026-10-16T10:00:00.000Z',
  ...overrides,
});

beforeEach(() => {
  h.query.mockReset();
});

describe('applyMessageStatus', () => {
  it('advances the row and reports it', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [{ id: 'm1', conversation_id: 'c1', status: 'sent' }],
      })
      .mockResolvedValueOnce({
        rows: [{ id: 'm1', conversation_id: 'c1' }],
      });

    const advanced = await applyMessageStatus('acc-1', status());
    expect(advanced).toEqual([{ id: 'm1', conversation_id: 'c1' }]);
    expect(h.query.mock.calls[1][1]).toContain('delivered');
  });

  it('ignores a delivered that arrives after read', async () => {
    h.query.mockResolvedValueOnce({
      rows: [{ id: 'm1', conversation_id: 'c1', status: 'read' }],
    });
    const advanced = await applyMessageStatus('acc-1', status());
    expect(advanced).toEqual([]);
    expect(h.query).toHaveBeenCalledTimes(1);
  });

  it('stores the failure reason alongside a valid failed status', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [{ id: 'm1', conversation_id: 'c1', status: 'sent' }],
      })
      .mockResolvedValueOnce({
        rows: [{ id: 'm1', conversation_id: 'c1' }],
      });
    await applyMessageStatus(
      'acc-1',
      status({
        status: 'failed',
        failure: { code: 131049, title: 'Blocked', details: 'd' },
      })
    );
    expect(h.query.mock.calls[1][1]).toEqual([
      'failed',
      131049,
      'Blocked',
      'd',
      ['m1'],
      ['sending', 'sent'],
    ]);
  });

  it('parks a status whose message row does not exist yet', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [] }) // findAccountMessages
      .mockResolvedValueOnce({ rows: [] }) // upsert pending
      .mockResolvedValueOnce({ rows: [] }); // prune old

    const advanced = await applyMessageStatus(
      'acc-1',
      status({ status: 'failed' })
    );
    expect(advanced).toEqual([]);
    expect(h.query.mock.calls[1][0]).toContain(
      'INSERT INTO public.pending_message_statuses'
    );
  });

  it('drops statuses outside the messages CHECK constraint', async () => {
    await applyMessageStatus('acc-1', status({ status: 'deleted' }));
    expect(h.query).not.toHaveBeenCalled();
  });
});

describe('applyPendingMessageStatuses', () => {
  it('applies a parked failure once the row is inserted, then clears it', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [
          {
            status: 'failed',
            error_code: 131026,
            error_title: 'Undeliverable',
            error_details: null,
          },
        ],
      }) // select pending
      .mockResolvedValueOnce({
        rows: [{ id: 'm1', conversation_id: 'c1', status: 'sent' }],
      }) // findAccountMessages
      .mockResolvedValueOnce({
        rows: [{ id: 'm1', conversation_id: 'c1' }],
      }) // update messages
      .mockResolvedValueOnce({ rows: [] }); // delete pending

    await applyPendingMessageStatuses('acc-1', 'wamid.1');
    expect(h.query.mock.calls[2][1]).toEqual([
      'failed',
      131026,
      'Undeliverable',
      null,
      ['m1'],
      ['sending', 'sent'],
    ]);
    expect(h.query.mock.calls[3][0]).toContain(
      'DELETE FROM public.pending_message_statuses'
    );
  });

  it('folds several parked statuses forward-only', async () => {
    h.query
      .mockResolvedValueOnce({
        rows: [
          { status: 'read', error_code: null, error_title: null, error_details: null },
          { status: 'delivered', error_code: null, error_title: null, error_details: null },
        ],
      })
      .mockResolvedValueOnce({
        rows: [{ id: 'm1', conversation_id: 'c1', status: 'sent' }],
      })
      .mockResolvedValueOnce({
        rows: [{ id: 'm1', conversation_id: 'c1' }],
      })
      .mockResolvedValueOnce({ rows: [] });

    await applyPendingMessageStatuses('acc-1', 'wamid.1');
    expect(h.query.mock.calls[2][1][0]).toBe('read');
  });
});
