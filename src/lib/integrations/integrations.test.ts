import { describe, expect, it } from 'vitest';
import { buildAuthHeaders } from './auth-headers';
import { normalizeIntegrationBaseUrl } from './base-url';

describe('normalizeIntegrationBaseUrl', () => {
  it('trims trailing slashes', () => {
    expect(normalizeIntegrationBaseUrl(' https://api.example.com/v1/ ')).toBe(
      'https://api.example.com/v1'
    );
  });

  it.each([
    'nope',
    'http://api.example.com',
    'file:///etc/passwd',
    'https://user:pass@example.com',
    'https://example.com?a=1',
    'https://example.com#x',
  ])('rejects %s', (url) => {
    expect(normalizeIntegrationBaseUrl(url)).toBeNull();
  });
});

describe('buildAuthHeaders', () => {
  it('builds each supported type', () => {
    expect(buildAuthHeaders('none', {})).toEqual({});
    expect(buildAuthHeaders('bearer', { token: 'x' })).toEqual({
      Authorization: 'Bearer x',
    });
    expect(buildAuthHeaders('api_key', { api_key: 'x' })).toEqual({
      'X-API-Key': 'x',
    });
    expect(buildAuthHeaders('basic', { username: 'a', password: 'b' })).toEqual(
      { Authorization: 'Basic YTpi' }
    );
    expect(
      buildAuthHeaders('custom_header', { headers: { 'X-A': 'b' } })
    ).toEqual({ 'X-A': 'b' });
  });

  it('supports OAuth2 access tokens and refuses missing credentials', () => {
    expect(() => buildAuthHeaders('bearer', {})).toThrow(/missing/);
    expect(() => buildAuthHeaders('oauth2', {})).toThrow(/missing/);
    expect(buildAuthHeaders('oauth2', { access_token: 'oa-tok' })).toEqual({
      Authorization: 'Bearer oa-tok',
    });
  });

  it('ignores custom headers for other auth types', () => {
    expect(
      buildAuthHeaders('bearer', { token: 'x', headers: { Host: 'evil' } })
    ).toEqual({ Authorization: 'Bearer x' });
  });
});
