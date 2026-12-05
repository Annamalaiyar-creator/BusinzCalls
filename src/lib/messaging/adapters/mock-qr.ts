import crypto from 'node:crypto';
import { isMockQrAllowedByEnvironment, ProviderCapabilityError } from '../registry';
import type {
  MessagingConnectionContext,
  MessagingProviderAdapter,
  NormalizedInboundEvent,
  ProviderCapabilities,
  ProviderHealthResult,
  ProviderMediaSendInput,
  ProviderSendResult,
  QrPairingSessionResult,
} from '../types';

export const MOCK_QR_CAPABILITIES: ProviderCapabilities = {
  supportsQrPairing: true,
  supportsCloudTemplates: false,
  supportsInteractiveMessages: false,
  supportsMediaSend: true,
  supportsHistorySync: true,
  supportsDeliveryReceipts: true,
  supportsAiAutoReply: true,
  supportsBroadcasts: false,
  supportsWebhookSignature: false,
  requires2faPinOnNewNumber: false,
};

function assertMockQrAllowed(): void {
  if (!isMockQrAllowedByEnvironment()) {
    throw new ProviderCapabilityError(
      'mock_qr_blocked',
      'Isolated Mock QR provider is disabled in production and requires ENABLE_MOCK_QR_PROVIDER=true.',
      403
    );
  }
}

export const mockQrAdapter: MessagingProviderAdapter = {
  providerKey: 'mock_qr',
  displayName: 'Isolated Mock QR Provider (Dev/Test Only)',
  capabilities: MOCK_QR_CAPABILITIES,

  async disconnect(_ctx: MessagingConnectionContext): Promise<void> {
    assertMockQrAllowed();
  },

  async getConnectionStatus(ctx: MessagingConnectionContext): Promise<ProviderHealthResult> {
    return this.healthCheck(ctx);
  },

  async healthCheck(ctx: MessagingConnectionContext): Promise<ProviderHealthResult> {
    assertMockQrAllowed();
    return {
      healthy: true,
      connectionState: 'connected',
      checkedAtIso: new Date().toISOString(),
      details: {
        simulated: true,
        phone_number_id: ctx.phoneNumberId,
      },
    };
  },

  async generateQrCode(ctx: {
    accountId: string;
    userId: string;
    sessionId: string;
  }): Promise<QrPairingSessionResult> {
    assertMockQrAllowed();
    const token = crypto.randomBytes(16).toString('hex');
    const expiresAtIso = new Date(Date.now() + 60_000).toISOString();
    return {
      qrPayload: `businzcalls-mock-qr://pair?session=${encodeURIComponent(ctx.sessionId)}&token=${token}`,
      expiresAtIso,
      status: 'pending_qr',
    };
  },

  async sendText(
    _ctx: MessagingConnectionContext,
    _input: { to: string; text: string; replyToMessageId?: string | null }
  ): Promise<ProviderSendResult> {
    assertMockQrAllowed();
    return {
      externalMessageId: `mockqr_${crypto.randomUUID()}`,
      providerMetadata: { simulated: true },
    };
  },

  async sendMedia(
    _ctx: MessagingConnectionContext,
    _input: ProviderMediaSendInput
  ): Promise<ProviderSendResult> {
    assertMockQrAllowed();
    return {
      externalMessageId: `mockqr_media_${crypto.randomUUID()}`,
      providerMetadata: { simulated: true },
    };
  },

  async fetchHistory(
    ctx: MessagingConnectionContext,
    _cursor?: string | null
  ): Promise<{ events: NormalizedInboundEvent[] & never[]; nextCursor: string | null }> {
    assertMockQrAllowed();
    void ctx;
    return { events: [], nextCursor: null };
  },
};
