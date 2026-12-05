import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertProviderCapability,
  getProviderAdapter,
  isMockQrAllowedByEnvironment,
  ProviderCapabilityError,
  registerProviderAdapter,
} from './registry';
import type { MessagingProviderAdapter } from './types';

describe('Phase I1 provider registry & environment gating', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('blocks mock_qr in production even if ENABLE_MOCK_QR_PROVIDER=true', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ENABLE_MOCK_QR_PROVIDER', 'true');
    expect(isMockQrAllowedByEnvironment()).toBe(false);

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('ENABLE_MOCK_QR_PROVIDER', 'false');
    expect(isMockQrAllowedByEnvironment()).toBe(false);

    vi.stubEnv('ENABLE_MOCK_QR_PROVIDER', 'true');
    expect(isMockQrAllowedByEnvironment()).toBe(true);
  });

  it('registers adapters and enforces capability checks', () => {
    const dummyAdapter: MessagingProviderAdapter = {
      providerKey: 'whatsapp_web_manual',
      displayName: 'Official WhatsApp Web (Manual)',
      capabilities: {
        supportsQrPairing: false,
        supportsCloudTemplates: false,
        supportsInteractiveMessages: false,
        supportsMediaSend: false,
        supportsHistorySync: false,
        supportsDeliveryReceipts: false,
        supportsAiAutoReply: false,
        supportsBroadcasts: false,
        supportsWebhookSignature: false,
        requires2faPinOnNewNumber: false,
      },
      async disconnect() {},
      async getConnectionStatus() {
        return {
          healthy: true,
          connectionState: 'connected',
          checkedAtIso: new Date().toISOString(),
        };
      },
      async healthCheck() {
        return {
          healthy: true,
          connectionState: 'connected',
          checkedAtIso: new Date().toISOString(),
        };
      },
      async sendText() {
        throw new ProviderCapabilityError('capability_not_supported', 'Manual only', 403);
      },
    };

    registerProviderAdapter(dummyAdapter);
    expect(getProviderAdapter('whatsapp_web_manual')).toBe(dummyAdapter);
    expect(() => assertProviderCapability(dummyAdapter, 'supportsAiAutoReply')).toThrow(
      /does not support supportsAiAutoReply/
    );
  });
});
