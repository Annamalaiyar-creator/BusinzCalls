import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deriveConnectionState,
  hashAuthorizationCode,
  inspectMetaToken,
  isConnectionEligibleForMessaging,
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

  it('enforces connection_state, is_active, and token_expires_at in isConnectionEligibleForMessaging', () => {
    expect(isConnectionEligibleForMessaging({ is_active: true, connection_state: 'connected' })).toEqual({
      eligible: true,
    });
    expect(
      isConnectionEligibleForMessaging({
        is_active: true,
        connection_state: 'token_expiring',
        token_expires_at: new Date(Date.now() + 60_000).toISOString(),
      })
    ).toEqual({ eligible: true });
    expect(
      isConnectionEligibleForMessaging({ is_active: false, connection_state: 'connected' })
    ).toEqual({ eligible: false, reason: 'connection_disabled' });
    for (const badState of ['connecting', 'action_required', 'failed', 'expired', 'disconnected']) {
      expect(
        isConnectionEligibleForMessaging({ is_active: true, connection_state: badState })
      ).toEqual({ eligible: false, reason: badState });
    }
    expect(
      isConnectionEligibleForMessaging({
        is_active: true,
        connection_state: 'connected',
        token_expires_at: new Date(Date.now() - 10_000).toISOString(),
      })
    ).toEqual({ eligible: false, reason: 'token_expired' });
  });

  describe('inspectMetaToken fail-closed validation', () => {
    const origAppId = process.env.META_APP_ID;
    const origSecret = process.env.META_APP_SECRET;
    const origFetch = globalThis.fetch;

    afterEach(() => {
      process.env.META_APP_ID = origAppId;
      process.env.META_APP_SECRET = origSecret;
      globalThis.fetch = origFetch;
      vi.restoreAllMocks();
    });

    it('rejects when META_APP_ID or META_APP_SECRET is missing', async () => {
      delete process.env.META_APP_ID;
      delete process.env.META_APP_SECRET;
      await expect(inspectMetaToken({ accessToken: 'tok' })).rejects.toThrow(
        /META_APP_ID and META_APP_SECRET are required/
      );
    });

    it('rejects tokens issued for another Meta App', async () => {
      process.env.META_APP_ID = '1713593973817679';
      process.env.META_APP_SECRET = 'secret123';
      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            data: {
              is_valid: true,
              app_id: '999999999999999',
              scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
              granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['waba_1'] }],
            },
          }),
          { status: 200 }
        )
      ) as typeof fetch;

      await expect(inspectMetaToken({ accessToken: 'tok' })).rejects.toThrow(
        /does not belong to the configured BusinzCalls Meta App/
      );
    });

    it('rejects tokens missing required permissions or authorized WABAs', async () => {
      process.env.META_APP_ID = '1713593973817679';
      process.env.META_APP_SECRET = 'secret123';
      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            data: {
              is_valid: true,
              app_id: '1713593973817679',
              scopes: ['whatsapp_business_management'],
              granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['waba_1'] }],
            },
          }),
          { status: 200 }
        )
      ) as typeof fetch;

      await expect(inspectMetaToken({ accessToken: 'tok' })).rejects.toThrow(
        /Missing required WhatsApp permissions: whatsapp_business_messaging/
      );
    });

    it('accepts valid token belonging to configured Meta App with required scopes and WABA', async () => {
      process.env.META_APP_ID = '1713593973817679';
      process.env.META_APP_SECRET = 'secret123';
      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            data: {
              is_valid: true,
              app_id: '1713593973817679',
              user_id: 'meta_u_42',
              expires_at: 1_900_000_000,
              scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
              granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['waba_1'] }],
            },
          }),
          { status: 200 }
        )
      ) as typeof fetch;

      const info = await inspectMetaToken({ accessToken: 'tok' });
      expect(info.isValid).toBe(true);
      expect(info.appId).toBe('1713593973817679');
      expect(info.metaUserId).toBe('meta_u_42');
      expect(info.wabaIds).toEqual(['waba_1']);
    });
  });
});
