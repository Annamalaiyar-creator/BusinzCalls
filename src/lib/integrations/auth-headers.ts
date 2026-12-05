const FORBIDDEN_HEADER_NAMES = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'proxy-authorization',
  'cookie',
]);

/** Build request headers for an integration from its decrypted credentials. */
export function buildAuthHeaders(
  authType: string,
  credentials: Record<string, unknown>
): Record<string, string> {
  const str = (key: string) => {
    const value = credentials[key];
    return typeof value === 'string' ? value : '';
  };

  switch (authType) {
    case 'none':
      return {};
    case 'bearer':
      if (str('token')) return { Authorization: `Bearer ${str('token')}` };
      break;
    case 'api_key':
      if (str('api_key')) {
        const headerName = str('header_name').trim() || 'X-API-Key';
        if (!FORBIDDEN_HEADER_NAMES.has(headerName.toLowerCase())) {
          return { [headerName]: str('api_key') };
        }
      }
      break;
    case 'basic':
      if (str('username') && str('password')) {
        const pair = `${str('username')}:${str('password')}`;
        return {
          Authorization: `Basic ${Buffer.from(pair).toString('base64')}`,
        };
      }
      break;
    case 'oauth2':
    case 'oauth2_client_credentials': {
      const accessToken = str('access_token') || str('token');
      if (accessToken) {
        return { Authorization: `Bearer ${accessToken}` };
      }
      break;
    }
    case 'custom_header': {
      const raw = credentials.headers;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const entries = Object.entries(raw).filter(
          (e): e is [string, string] =>
            typeof e[1] === 'string' &&
            !FORBIDDEN_HEADER_NAMES.has(e[0].toLowerCase())
        );
        if (entries.length > 0) return Object.fromEntries(entries);
      }
      break;
    }
  }
  throw new Error('Credentials are missing for this auth type');
}

export function sanitizeCustomHeaders(
  headers: Record<string, unknown> | null | undefined
): Record<string, string> {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.trim();
    if (
      key &&
      typeof v === 'string' &&
      !FORBIDDEN_HEADER_NAMES.has(key.toLowerCase()) &&
      !key.toLowerCase().includes('authorization')
    ) {
      out[key] = v;
    }
  }
  return out;
}
