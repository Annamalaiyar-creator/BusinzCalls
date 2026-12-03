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
      if (str('api_key')) return { 'X-API-Key': str('api_key') };
      break;
    case 'basic':
      if (str('username') && str('password')) {
        const pair = `${str('username')}:${str('password')}`;
        return {
          Authorization: `Basic ${Buffer.from(pair).toString('base64')}`,
        };
      }
      break;
    case 'custom_header': {
      const raw = credentials.headers;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const entries = Object.entries(raw).filter(
          (e): e is [string, string] => typeof e[1] === 'string'
        );
        if (entries.length > 0) return Object.fromEntries(entries);
      }
      break;
    }
    case 'oauth2':
      throw new Error('OAuth 2.0 is not supported yet');
  }
  throw new Error('Credentials are missing for this auth type');
}
