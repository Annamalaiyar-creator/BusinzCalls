import crypto from 'node:crypto';
import { getMetaGraphApiBase } from './api-version';
import { MetaApiError } from './meta-api';

export type OnboardingMode = 'embedded_signup' | 'coexistence';

export type ConnectionState =
  | 'connecting'
  | 'connected'
  | 'action_required'
  | 'token_expiring'
  | 'expired'
  | 'disconnected'
  | 'failed';

const TOKEN_EXPIRING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_OAUTH_EXPIRES_IN_SEC = 60 * 24 * 60 * 60; // 60 days

export function getMetaEmbeddedSignupConfig() {
  const appId =
    process.env.META_APP_ID?.trim() ||
    process.env.NEXT_PUBLIC_META_APP_ID?.trim() ||
    '1713593973817679';
  const appSecret =
    process.env.META_APP_SECRET?.trim() ||
    process.env.WHATSAPP_APP_SECRET?.trim() ||
    '';
  const configId =
    process.env.META_EMBEDDED_SIGNUP_CONFIG_ID?.trim() ||
    process.env.NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID?.trim() ||
    '1140938265499580';
  return { appId, appSecret, configId };
}

export function hashAuthorizationCode(code: string): string {
  return crypto.createHash('sha256').update(code.trim()).digest('hex');
}

export function isValidMetaPostMessageOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return (
      u.protocol === 'https:' &&
      (u.hostname === 'www.facebook.com' ||
        u.hostname === 'web.facebook.com' ||
        u.hostname.endsWith('.facebook.com'))
    );
  } catch {
    return false;
  }
}

export function deriveConnectionState(params: {
  status: string;
  isActive: boolean;
  tokenExpiresAt?: string | null;
  lastError?: string | null;
  explicitState?: string | null;
}): ConnectionState {
  if (params.explicitState === 'connecting') return 'connecting';
  if (params.explicitState === 'failed') return 'failed';
  if (params.explicitState === 'action_required') return 'action_required';
  if (!params.isActive || params.status === 'disconnected') return 'disconnected';

  if (params.tokenExpiresAt) {
    const expMs = new Date(params.tokenExpiresAt).getTime();
    if (Number.isFinite(expMs)) {
      if (expMs <= Date.now()) return 'expired';
      if (expMs - Date.now() <= TOKEN_EXPIRING_WINDOW_MS) return 'token_expiring';
    }
  }

  if (params.lastError) return 'action_required';
  return 'connected';
}

export function isTokenExpired(tokenExpiresAt: string | null | undefined): boolean {
  if (!tokenExpiresAt) return false;
  const ms = new Date(tokenExpiresAt).getTime();
  return Number.isFinite(ms) && ms <= Date.now();
}

export interface MetaTokenExchangeResult {
  accessToken: string;
  tokenType: string;
  expiresInSeconds: number;
  expiresAtIso: string;
}

export async function exchangeMetaOAuthCode(params: {
  code: string;
}): Promise<MetaTokenExchangeResult> {
  const { appId, appSecret } = getMetaEmbeddedSignupConfig();
  if (!appId || !appSecret) {
    throw new MetaApiError('META_APP_ID and META_APP_SECRET are required on the server.', {
      httpStatus: 500,
    });
  }

  const url = new URL(`${getMetaGraphApiBase()}/oauth/access_token`);
  url.searchParams.set('client_id', appId);
  url.searchParams.set('client_secret', appSecret);
  url.searchParams.set('code', params.code.trim());

  const res = await fetch(url.toString(), { method: 'GET' });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    token_type?: string;
    expires_in?: number;
    error?: { message?: string; code?: number; error_subcode?: number; type?: string; fbtrace_id?: string };
  };

  if (!res.ok || !body.access_token) {
    throw new MetaApiError(
      body.error?.message || 'Failed to exchange authorization code with Meta.',
      {
        code: body.error?.code ?? null,
        subcode: body.error?.error_subcode ?? null,
        type: body.error?.type ?? null,
        fbtraceId: body.error?.fbtrace_id ?? null,
        httpStatus: res.status || 400,
      }
    );
  }

  const expiresInSeconds =
    typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) && body.expires_in > 0
      ? Math.floor(body.expires_in)
      : DEFAULT_OAUTH_EXPIRES_IN_SEC;

  return {
    accessToken: body.access_token,
    tokenType: body.token_type || 'bearer',
    expiresInSeconds,
    expiresAtIso: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
  };
}

export interface MetaTokenDebugInfo {
  isValid: boolean;
  scopes: string[];
  wabaIds: string[];
  expiresAtIso: string | null;
}

export async function inspectMetaToken(params: {
  accessToken: string;
}): Promise<MetaTokenDebugInfo> {
  const { appId, appSecret } = getMetaEmbeddedSignupConfig();
  if (!appId || !appSecret) {
    return { isValid: true, scopes: [], wabaIds: [], expiresAtIso: null };
  }

  const url = new URL(`${getMetaGraphApiBase()}/debug_token`);
  url.searchParams.set('input_token', params.accessToken);
  url.searchParams.set('access_token', `${appId}|${appSecret}`);

  const res = await fetch(url.toString(), { method: 'GET' });
  const body = (await res.json().catch(() => ({}))) as {
    data?: {
      is_valid?: boolean;
      expires_at?: number;
      scopes?: string[];
      granular_scopes?: Array<{ scope?: string; target_ids?: string[] }>;
    };
    error?: { message?: string; code?: number };
  };

  if (!res.ok || !body.data) {
    throw new MetaApiError(
      body.error?.message || 'Failed to inspect Meta token.',
      { code: body.error?.code ?? null, httpStatus: res.status || 400 }
    );
  }

  const wabaIds = new Set<string>();
  for (const gs of body.data.granular_scopes ?? []) {
    if (
      gs.scope === 'whatsapp_business_management' ||
      gs.scope === 'whatsapp_business_messaging'
    ) {
      for (const id of gs.target_ids ?? []) {
        if (id) wabaIds.add(id);
      }
    }
  }

  const expiresAtIso =
    typeof body.data.expires_at === 'number' && body.data.expires_at > 0
      ? new Date(body.data.expires_at * 1000).toISOString()
      : null;

  return {
    isValid: body.data.is_valid !== false,
    scopes: body.data.scopes ?? [],
    wabaIds: Array.from(wabaIds),
    expiresAtIso,
  };
}

export async function subscribeAppToWaba(params: {
  wabaId: string;
  accessToken: string;
}): Promise<void> {
  const url = `${getMetaGraphApiBase()}/${encodeURIComponent(params.wabaId)}/subscribed_apps`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      'Content-Type': 'application/json',
    },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: { message?: string; code?: number; fbtrace_id?: string };
    };
    throw new MetaApiError(
      body.error?.message || 'Failed to subscribe BusinzCalls webhook to WABA.',
      {
        code: body.error?.code ?? null,
        fbtraceId: body.error?.fbtrace_id ?? null,
        httpStatus: res.status,
      }
    );
  }
}

export function verifyMetaSignedRequest<T = Record<string, unknown>>(
  signedRequest: string,
  appSecret: string
): T | null {
  if (!signedRequest || !appSecret) return null;
  const parts = signedRequest.split('.');
  if (parts.length !== 2) return null;
  const [encodedSig, encodedPayload] = parts;
  if (!encodedSig || !encodedPayload) return null;

  const normalizeB64 = (s: string) =>
    s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);

  const expectedSig = crypto
    .createHmac('sha256', appSecret)
    .update(encodedPayload)
    .digest();

  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(normalizeB64(encodedSig), 'base64');
  } catch {
    return null;
  }
  if (actualSig.length !== expectedSig.length) return null;
  if (!crypto.timingSafeEqual(actualSig, expectedSig)) return null;

  try {
    const jsonStr = Buffer.from(normalizeB64(encodedPayload), 'base64').toString('utf8');
    return JSON.parse(jsonStr) as T;
  } catch {
    return null;
  }
}
