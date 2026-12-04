import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import {
  LEASE_RPC_ATTEMPTS,
  acquireWizardDeliveryLease,
  isBroadcastDeliveryInFlight,
  renewWizardDeliveryLease,
} from './broadcast-delivery-lease';

const SERVER_LEASE = '2026-08-11T12:05:00.123456+00:00';
const noSleep = vi.fn<(ms: number) => Promise<void>>(async () => undefined);

beforeEach(() => {
  h.query.mockReset();
  noSleep.mockReset();
});

describe('acquireWizardDeliveryLease', () => {
  it('takes the lease token when the database grants the lease', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ id: 'bc-1' }] });
    const res = await acquireWizardDeliveryLease('bc-1', noSleep);
    expect(res.status).toBe('held');
    if (res.status === 'held') {
      expect(typeof res.lease).toBe('string');
      expect(res.lease.length).toBeGreaterThan(0);
    }
    expect(h.query.mock.calls[0][1][0]).toBe('bc-1');
  });

  it('reports the lease as lost when a resume already holds the broadcast', async () => {
    h.query.mockResolvedValueOnce({ rows: [] });
    expect(await acquireWizardDeliveryLease('bc-1', noSleep)).toEqual({
      status: 'lost',
    });
  });
});

describe('renewWizardDeliveryLease', () => {
  it('renews against the lease the wizard holds', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ id: 'bc-1' }] });
    expect(
      await renewWizardDeliveryLease('bc-1', 'held-lease', noSleep)
    ).toEqual({
      status: 'held',
      lease: 'held-lease',
    });
    expect(h.query.mock.calls[0][1][0]).toBe('bc-1');
  });

  it('reports the lease as lost once a resume has taken it over', async () => {
    h.query.mockResolvedValueOnce({ rows: [] });
    expect(
      await renewWizardDeliveryLease('bc-1', 'held-lease', noSleep)
    ).toEqual({
      status: 'lost',
    });
    expect(h.query).toHaveBeenCalledTimes(1);
  });

  it('retries a transient failure with backoff instead of giving the lease up', async () => {
    const sleep = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
    h.query
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce({ rows: [{ id: 'bc-1' }] });
    expect(
      await renewWizardDeliveryLease('bc-1', 'held-lease', sleep)
    ).toEqual({
      status: 'held',
      lease: 'held-lease',
    });
    expect(h.query).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('reports an error, not a lost lease, when every attempt fails', async () => {
    const sleep = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
    h.query.mockRejectedValue(new Error('upstream timeout'));
    expect(
      await renewWizardDeliveryLease('bc-1', 'held-lease', sleep)
    ).toEqual({
      status: 'error',
      message: 'upstream timeout',
    });
    expect(h.query).toHaveBeenCalledTimes(LEASE_RPC_ATTEMPTS);
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([1000, 2000]);
  });
});

describe('isBroadcastDeliveryInFlight', () => {
  it('trusts the database clock', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ id: 'bc-1' }] });
    expect(await isBroadcastDeliveryInFlight('bc-1')).toBe(true);
    expect(h.query.mock.calls[0][1][0]).toBe('bc-1');
  });

  it('falls back to showing Resume when the check fails', async () => {
    h.query.mockRejectedValueOnce(new Error('boom'));
    expect(await isBroadcastDeliveryInFlight('bc-1')).toBe(false);
  });
});
