import { createHmac } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from './middleware';

const TEST_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function makeSignedCookie(rawToken: string, secret = TEST_SECRET): string {
  const sig = createHmac('sha256', secret).update(rawToken).digest('base64url');
  return `${rawToken}.${sig}`;
}

beforeEach(() => {
  process.env.AUTH_SESSION_SECRET = TEST_SECRET;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('middleware — native bc_session verification', () => {
  it('redirects an unauthenticated user from /dashboard to /login', async () => {
    const res = await middleware(new NextRequest('https://app.test/dashboard'));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/login');
  });

  it('rejects a tampered bc_session cookie on /dashboard', async () => {
    const req = new NextRequest('https://app.test/dashboard', {
      headers: { cookie: 'bc_session=token123.tampered_signature' },
    });
    const res = await middleware(req);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/login');
  });

  it('redirects a signed-in user off /login to /dashboard', async () => {
    const req = new NextRequest('https://app.test/login', {
      headers: { cookie: `bc_session=${makeSignedCookie('valid-token-1')}` },
    });
    const res = await middleware(req);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/dashboard');
  });

  it('redirects a signed-in user with an invite token to /join/<token>', async () => {
    const req = new NextRequest('https://app.test/login?invite=abc123', {
      headers: { cookie: `bc_session=${makeSignedCookie('valid-token-1')}` },
    });
    const res = await middleware(req);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/join/abc123');
  });

  it('passes through for a signed-in user on a protected page', async () => {
    const req = new NextRequest('https://app.test/dashboard', {
      headers: { cookie: `bc_session=${makeSignedCookie('valid-token-1')}` },
    });
    const res = await middleware(req);
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  it('returns 401 for unauthenticated protected API endpoints while allowing webhooks', async () => {
    const unauthWa = await middleware(new NextRequest('https://app.test/api/whatsapp/send'));
    expect(unauthWa.status).toBe(401);

    const unauthStorage = await middleware(new NextRequest('https://app.test/api/native-storage/upload'));
    expect(unauthStorage.status).toBe(401);

    const unauthRealtime = await middleware(new NextRequest('https://app.test/api/realtime/events'));
    expect(unauthRealtime.status).toBe(401);

    const webhook = await middleware(new NextRequest('https://app.test/api/whatsapp/webhook'));
    expect(webhook.status).toBe(200);
  });
});

describe('middleware — protectedPaths covers every dashboard route', () => {
  it('redirects every top-level directory under src/app/(dashboard) when signed out', async () => {
    const dashboardDir = join(process.cwd(), 'src/app/(dashboard)');
    const topLevelRoutes = readdirSync(dashboardDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `/${entry.name}`);

    expect(topLevelRoutes.length).toBeGreaterThan(0);

    for (const route of topLevelRoutes) {
      const res = await middleware(new NextRequest(`https://app.test${route}`));
      expect(res.status, `${route} should redirect to /login`).toBe(307);
      expect(
        res.headers.get('location'),
        `${route} should redirect to /login`
      ).toContain('/login');
    }
  });
});
