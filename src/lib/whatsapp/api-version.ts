const GRAPH_API_VERSION_RE = /^v\d+\.\d+$/;
export const DEFAULT_META_GRAPH_API_VERSION = 'v21.0';

/**
 * Validate a Meta Graph API version string (e.g. `v21.0`, `v27.0`).
 */
export function isValidGraphApiVersion(version: string): boolean {
  return GRAPH_API_VERSION_RE.test(version.trim());
}

/**
 * Resolve the outbound Meta Graph API version from `META_GRAPH_API_VERSION`,
 * falling back to `DEFAULT_META_GRAPH_API_VERSION` (`v21.0`) when unset.
 * Throws if explicitly configured to an invalid format so typos fail loudly.
 */
export function getMetaGraphApiVersion(): string {
  const configured = process.env.META_GRAPH_API_VERSION?.trim();
  if (!configured) return DEFAULT_META_GRAPH_API_VERSION;
  if (!isValidGraphApiVersion(configured)) {
    throw new Error(
      `Invalid META_GRAPH_API_VERSION "${configured}". Expected format like "v21.0" or "v27.0".`
    );
  }
  return configured;
}

/**
 * Base URL for outbound Meta Graph API calls.
 * Note: Inbound webhook parsing (e.g. v27.0 payloads) is independent of
 * the outbound Graph API version configured here.
 */
export function getMetaGraphApiBase(): string {
  return `https://graph.facebook.com/${getMetaGraphApiVersion()}`;
}
