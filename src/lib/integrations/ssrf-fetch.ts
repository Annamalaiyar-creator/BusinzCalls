import { isDeliverableUrl } from '@/lib/webhooks/ssrf';
import {
  INVALID_BASE_URL_MESSAGE,
  isAllowedDevLocalCrmUrl,
  normalizeIntegrationBaseUrl,
} from '@/lib/integrations/base-url';

export interface SafeFetchOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface SafeFetchResult {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
  durationMs: number;
}

/**
 * Resolve and validate a target URL against SSRF rules (must be public https://
 * and resolve outside private/loopback/metadata ranges).
 */
export async function validateIntegrationTargetUrl(
  baseUrl: string,
  endpointPath = ''
): Promise<string> {
  const normalizedBase = normalizeIntegrationBaseUrl(baseUrl);
  if (!normalizedBase) {
    throw new Error(INVALID_BASE_URL_MESSAGE);
  }

  let targetUrl: string;
  if (!endpointPath || endpointPath === '/') {
    targetUrl = normalizedBase;
  } else {
    const cleanedPath = endpointPath.startsWith('/')
      ? endpointPath
      : `/${endpointPath}`;
    // Prevent scheme/host override via path injection
    if (cleanedPath.startsWith('//') || cleanedPath.includes('://')) {
      throw new Error('Invalid endpoint path');
    }
    const parsed = new URL(`${normalizedBase}${cleanedPath}`);
    if (parsed.origin !== new URL(normalizedBase).origin) {
      throw new Error('Endpoint path cannot change integration origin');
    }
    targetUrl = parsed.toString();
  }

  if (isAllowedDevLocalCrmUrl(targetUrl, { requireApprovedPath: true })) {
    return targetUrl;
  }

  const deliverable = await isDeliverableUrl(targetUrl);
  if (!deliverable) {
    throw new Error(
      'Destination blocked by SSRF policy (private, loopback, or metadata addresses are forbidden)'
    );
  }
  return targetUrl;
}

/**
 * Execute an SSRF-safe outbound HTTP request with redirect blocking and bounded timeout.
 */
export async function safeIntegrationFetch(
  targetUrl: string,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
  const start = Date.now();
  const devLocalAllowed = isAllowedDevLocalCrmUrl(targetUrl, {
    requireApprovedPath: true,
  });
  const deliverable = devLocalAllowed ? true : await isDeliverableUrl(targetUrl);
  if (!deliverable) {
    throw new Error(
      'Destination blocked by SSRF policy (private, loopback, or metadata addresses are forbidden)'
    );
  }

  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 10_000, 500), 30_000);
  const res = await fetch(targetUrl, {
    method: options.method ?? 'GET',
    headers: options.headers,
    body: options.body,
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });

  // Never follow redirects blindly (prevents open-redirect SSRF bypass)
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw new Error(`Redirect responses (${res.status}) are blocked for security`);
  }

  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  const outHeaders: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    if (!['set-cookie', 'authorization'].includes(k.toLowerCase())) {
      outHeaders[k] = v;
    }
  });

  return {
    ok: res.ok,
    status: res.status,
    headers: outHeaders,
    text: text.slice(0, 50_000),
    json,
    durationMs: Date.now() - start,
  };
}

/** Redact sensitive header values for logs and test playground output. */
export function redactHeaders(
  headers: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (
      lower === 'authorization' ||
      lower.includes('api-key') ||
      lower.includes('token') ||
      lower.includes('secret')
    ) {
      out[k] = v.length > 8 ? `${v.slice(0, 4)}***` : '***';
    } else {
      out[k] = v;
    }
  }
  return out;
}
