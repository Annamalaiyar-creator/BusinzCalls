/**
 * Verify Origin / Referer for state-changing browser requests to native endpoints.
 */
export function verifyCsrfOrigin(request: Request): boolean {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }

  const origin = request.headers.get('origin');
  const host = request.headers.get('host');
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL;

  if (!origin) {
    // Allow non-browser / same-origin server calls only if explicit host matches referer
    const referer = request.headers.get('referer');
    if (!referer) return false;
    try {
      const refHost = new URL(referer).host;
      if (host && refHost === host) return true;
      if (siteUrl && refHost === new URL(siteUrl).host) return true;
    } catch {
      return false;
    }
    return false;
  }

  try {
    const originHost = new URL(origin).host;
    if (host && originHost === host) return true;
    if (siteUrl && originHost === new URL(siteUrl).host) return true;
  } catch {
    return false;
  }
  return false;
}
