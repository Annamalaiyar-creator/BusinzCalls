import { NextResponse, type NextRequest } from 'next/server';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';

const SESSION_COOKIE_NAME = 'bc_session';
const ADMIN_SESSION_COOKIE_NAME = 'bc_admin_session';
const ADMIN_HMAC_DOMAIN = 'businzcalls-platform-admin:';

function getSessionSecret(): string | null {
  const isProd = process.env.NODE_ENV === 'production';
  const secret = isProd
    ? process.env.AUTH_SESSION_SECRET
    : process.env.AUTH_SESSION_SECRET || process.env.ENCRYPTION_KEY;
  if (!secret || secret.length < 32) return null;
  if (isProd && process.env.ENCRYPTION_KEY && secret === process.env.ENCRYPTION_KEY) {
    return null;
  }
  return secret;
}

function getAdminSessionSecret(): string | null {
  const isProd = process.env.NODE_ENV === 'production';
  const secret = isProd
    ? process.env.ADMIN_SESSION_SECRET
    : process.env.ADMIN_SESSION_SECRET ||
      process.env.AUTH_SESSION_SECRET ||
      process.env.ENCRYPTION_KEY;
  if (!secret || secret.length < 32) return null;
  if (
    isProd &&
    ((process.env.AUTH_SESSION_SECRET && secret === process.env.AUTH_SESSION_SECRET) ||
      (process.env.ENCRYPTION_KEY && secret === process.env.ENCRYPTION_KEY))
  ) {
    return null;
  }
  return secret;
}

function toBase64Url(bytes: ArrayBuffer): string {
  const arr = new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < arr.length; i++) {
    bin += String.fromCharCode(arr[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function hasValidSessionCookie(request: NextRequest): Promise<boolean> {
  const cookieValue = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!cookieValue) return false;

  const dot = cookieValue.lastIndexOf('.');
  if (dot <= 0) return false;
  const rawToken = cookieValue.slice(0, dot);
  const sig = cookieValue.slice(dot + 1);
  if (!rawToken || !sig) return false;

  const secret = getSessionSecret();
  if (!secret) return false;

  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await globalThis.crypto.subtle.sign('HMAC', key, enc.encode(rawToken));
  const expected = toBase64Url(mac);
  return timingSafeEqualStr(sig, expected);
}

async function hasValidAdminCookie(request: NextRequest): Promise<boolean> {
  const cookieValue = request.cookies.get(ADMIN_SESSION_COOKIE_NAME)?.value;
  if (!cookieValue) return false;

  const dot = cookieValue.lastIndexOf('.');
  if (dot <= 0) return false;
  const rawToken = cookieValue.slice(0, dot);
  const sig = cookieValue.slice(dot + 1);
  if (!rawToken || !sig) return false;

  const secret = getAdminSessionSecret();
  if (!secret) return false;

  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await globalThis.crypto.subtle.sign(
    'HMAC',
    key,
    enc.encode(`${ADMIN_HMAC_DOMAIN}${rawToken}`)
  );
  const expected = toBase64Url(mac);
  return timingSafeEqualStr(sig, expected);
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Separate Super Admin Portal (/admin) and APIs (/api/admin)
  if (pathname.startsWith('/admin')) {
    const adminAuthed = await hasValidAdminCookie(request);
    if (pathname === '/admin/login') {
      if (adminAuthed) {
        const url = request.nextUrl.clone();
        url.pathname = '/admin';
        url.search = '';
        return NextResponse.redirect(url);
      }
      return NextResponse.next({ request });
    }
    if (!adminAuthed) {
      const url = request.nextUrl.clone();
      url.pathname = '/admin/login';
      url.search = '';
      return NextResponse.redirect(url);
    }
    return NextResponse.next({ request });
  }

  if (
    pathname.startsWith('/api/') &&
    !pathname.startsWith('/api/v1/') &&
    !pathname.startsWith('/api/whatsapp/webhook') &&
    pathname !== '/api/meta-channels/webhook' &&
    !pathname.startsWith('/api/integrations/webhooks/') &&
    !pathname.startsWith('/api/meta/') &&
    !(pathname.startsWith('/api/whatsapp/providers/') && pathname.endsWith('/webhook')) &&
    pathname !== '/api/automations/cron' &&
    pathname !== '/api/flows/cron' &&
    pathname !== '/api/admin/trials/notifications' &&
    pathname !== '/api/ai/voice-test/live' &&
    !verifyCsrfOrigin(request)
  ) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  if (
    pathname.startsWith('/api/admin/') &&
    pathname !== '/api/admin/auth/login' &&
    !(pathname === '/api/admin/trials/notifications' && Boolean(request.headers.get('x-cron-secret')))
  ) {
    const adminAuthed = await hasValidAdminCookie(request);
    if (!adminAuthed) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    return NextResponse.next({ request });
  }

  const authenticated = await hasValidSessionCookie(request);

  if (
    authenticated &&
    (pathname === '/login' ||
      pathname === '/signup' ||
      pathname === '/forgot-password')
  ) {
    const url = request.nextUrl.clone();
    const inviteToken = request.nextUrl.searchParams.get('invite');
    if (inviteToken && (pathname === '/login' || pathname === '/signup')) {
      url.pathname = `/join/${encodeURIComponent(inviteToken)}`;
      url.search = '';
    } else {
      url.pathname = '/dashboard';
      url.search = '';
    }
    return NextResponse.redirect(url);
  }

  const protectedPaths = [
    '/dashboard',
    '/inbox',
    '/contacts',
    '/pipelines',
    '/broadcasts',
    '/automations',
    '/flows',
    '/agents',
    '/integrations',
    '/notifications',
    '/monitoring',
    '/my-leads',
    '/my-ai',
    '/settings',
  ];
  if (
    !authenticated &&
    protectedPaths.some((path) => pathname.startsWith(path))
  ) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    return NextResponse.redirect(url);
  }

  if (
    !authenticated &&
    ((pathname.startsWith('/api/whatsapp/') && !pathname.includes('/webhook')) ||
      pathname.startsWith('/api/native-storage/') ||
      pathname.startsWith('/api/realtime/'))
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  return NextResponse.next({ request });
}

export const config = {
  matcher: [
    // voice-test/live checks its own per-call token; a session lookup here
    // would add a database round trip to every sentence of a call.
    '/((?!_next/static|_next/image|favicon.ico|api/ai/voice-test/live|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
