import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  deriveConnectionState,
  hashAuthorizationCode,
  isTokenExpired,
  isValidMetaPostMessageOrigin,
  verifyMetaSignedRequest,
} from './embedded-signup';

describe('Phase H embedded signup & coexistence helpers', () => {
  it('validates Meta postMessage origins strictly', () => {
    expect(isValidMetaPostMessageOrigin('https://www.facebook.com')).toBe(true);
    expect(isValidMetaPostMessageOrigin('https://web.facebook.com')).toBe(true);
    expect(isValidMetaPostMessageOrigin('http://www.facebook.com')).toBe(false);
    expect(isValidMetaPostMessageOrigin('https://evil-facebook.com')).toBe(false);
    expect(isValidMetaPostMessageOrigin('not-a-url')).toBe(false);
  });

  it('verifies Meta HMAC-SHA256 signed_request payloads', () => {
    const secret = 'test_app_secret_123';
    const payload = Buffer.from(JSON.stringify({ user_id: '12345', algorithm: 'HMAC-SHA256' }))
      .toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    const signed = `${sig}.${payload}`;

    expect(verifyMetaSignedRequest<{ user_id: string }>(signed, secret)).toEqual({
      user_id: '12345',
      algorithm: 'HMAC-SHA256',
    });
    expect(verifyMetaSignedRequest(signed, 'wrong_secret')).toBeNull();
    expect(verifyMetaSignedRequest('bad.payload', secret)).toBeNull();
  });

  it('derives connection states including token_expiring, expired, and disconnected', () => {
    expect(deriveConnectionState({ status: 'disconnected', isActive: false })).toBe('disconnected');
    expect(
      deriveConnectionState({
        status: 'connected',
        isActive: true,
        tokenExpiresAt: new Date(Date.now() - 10_000).toISOString(),
      })
    ).toBe('expired');
    expect(
      deriveConnectionState({
        status: 'connected',
        isActive: true,
        tokenExpiresAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
      })
    ).toBe('token_expiring');
    expect(
      deriveConnectionState({
        status: 'connected',
        isActive: true,
        tokenExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      })
    ).toBe('connected');
  });

  it('detects expired tokens and hashes authorization codes deterministically', () => {
    expect(isTokenExpired(null)).toBe(false);
    expect(isTokenExpired(new Date(Date.now() - 1000).toISOString())).toBe(true);
    expect(isTokenExpired(new Date(Date.now() + 60_000).toISOString())).toBe(false);
    expect(hashAuthorizationCode('abc')).toBe(hashAuthorizationCode(' abc '));
    expect(hashAuthorizationCode('abc')).toHaveLength(64);
  });
});
