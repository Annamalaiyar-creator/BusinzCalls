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
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return url.toString().replace(/\/+$/, '');
}

export const INVALID_BASE_URL_MESSAGE =
  'base_url must be a public https:// URL without credentials, query or fragment';
