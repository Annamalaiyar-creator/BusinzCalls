import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getActiveNativeSession: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({
  getActiveNativeSession: mocks.getActiveNativeSession,
}));

import { GET } from './route';

function request(query: string): Request {
  return new Request(`http://localhost:3000/auth/callback?${query}`);
}

beforeEach(() => {
  mocks.getActiveNativeSession.mockReset();
});

describe('GET /auth/callback', () => {
  it('redirects an authenticated session to the validated next path', async () => {
    mocks.getActiveNativeSession.mockResolvedValue({ userId: 'u1', accountId: 'a1' });
    const res = await GET(request('next=%2Freset-password'));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('http://localhost:3000/reset-password');
  });

  it('defaults next to /dashboard when absent', async () => {
    mocks.getActiveNativeSession.mockResolvedValue({ userId: 'u1', accountId: 'a1' });
    const res = await GET(request(''));
    expect(res.headers.get('location')).toBe('http://localhost:3000/dashboard');
  });

  it('refuses an off-origin next and falls back to /dashboard', async () => {
    mocks.getActiveNativeSession.mockResolvedValue({ userId: 'u1', accountId: 'a1' });
    for (const next of ['//evil.example', 'https://evil.example']) {
      const res = await GET(request(`next=${encodeURIComponent(next)}`));
      expect(res.headers.get('location')).toBe('http://localhost:3000/dashboard');
    }
  });

  it('redirects to /login when there is no active native session', async () => {
    mocks.getActiveNativeSession.mockResolvedValue(null);
    const res = await GET(request('next=%2Fdashboard'));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('http://localhost:3000/login');
  });
});
