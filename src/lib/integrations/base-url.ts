const APPROVED_LOCAL_PATHS = ['/api/mcp', '/api/external/v1'];

/**
 * Narrowly scoped development-only check for connecting to the local Businz CRM
 * backend. Always returns false in production or when the explicit dev flag is unset.
 */
export function isAllowedDevLocalCrmUrl(
  rawUrl: string,
  options: { requireApprovedPath?: boolean } = {}
): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  if (process.env.BUSINZCALLS_DEV_ALLOW_LOCAL_CRM !== 'true') return false;

  const allowedOriginRaw = (process.env.BUSINZCALLS_DEV_LOCAL_CRM_ORIGIN || '').trim();
  if (!allowedOriginRaw) return false;

  let allowedUrl: URL;
  let targetUrl: URL;
  try {
    allowedUrl = new URL(allowedOriginRaw);
    targetUrl = new URL(rawUrl.trim());
  } catch {
    return false;
  }

  if (allowedUrl.protocol !== 'http:' && allowedUrl.protocol !== 'https:') {
    return false;
  }
  if (
    allowedUrl.hostname !== '127.0.0.1' &&
    allowedUrl.hostname !== 'localhost'
  ) {
    return false;
  }
  if (targetUrl.origin !== allowedUrl.origin) return false;
  if (targetUrl.username || targetUrl.password || targetUrl.hash) return false;

  if (options.requireApprovedPath) {
    const p = targetUrl.pathname;
    const pathOk = APPROVED_LOCAL_PATHS.some(
      (prefix) => p === prefix || p.startsWith(`${prefix}/`)
    );
    if (!pathOk) return false;
  }

  return true;
}

/**
 * Normalise an integration's base URL, or return null when it is not one
 * we are willing to send credentials to. Private-address checks need DNS
 * and happen at request time (`isDeliverableUrl`), not here.
 */
export function normalizeIntegrationBaseUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;

  if (url.protocol === 'https:') {
    return url.toString().replace(/\/+$/, '');
  }

  // Development-only exception for exact approved local Businz CRM origin
  if (isAllowedDevLocalCrmUrl(url.toString())) {
    return url.toString().replace(/\/+$/, '');
  }

  return null;
}

export const INVALID_BASE_URL_MESSAGE =
  'base_url must be a public https:// URL without credentials, query or fragment';
