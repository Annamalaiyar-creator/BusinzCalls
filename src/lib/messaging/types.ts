export type ProviderKey =
  | 'meta_cloud'
  | 'bsp_360dialog'
  | 'bsp_twilio'
  | 'mock_qr'
  | 'whatsapp_web_manual'
  | 'assisted_onboarding'
  | 'bsp'
  | (string & {});

export type UniversalConnectionMethod =
  | 'manual'
  | 'embedded_signup'
  | 'coexistence'
  | 'bsp'
  | 'bsp_360dialog'
  | 'bsp_twilio'
  | 'mock_qr'
  | 'whatsapp_web_manual';

export interface ProviderCapabilities {
  supportsQrPairing: boolean;
  supportsCloudTemplates: boolean;
  supportsInteractiveMessages: boolean;
  supportsMediaSend: boolean;
  supportsHistorySync: boolean;
  supportsDeliveryReceipts: boolean;
  supportsAiAutoReply: boolean;
  supportsBroadcasts: boolean;
  supportsWebhookSignature: boolean;
  requires2faPinOnNewNumber: boolean;
}

export interface MessagingConnectionContext {
  accountId: string;
  whatsappConfigId: string;
  providerKey: ProviderKey;
  connectionMethod: UniversalConnectionMethod;
  phoneNumberId: string;
  wabaId: string | null;
  accessToken: string;
  displayPhoneNumber: string | null;
  displayName: string | null;
  externalSessionRef?: string | null;
}

export interface ProviderSendResult {
  externalMessageId: string;
  providerMetadata?: Record<string, unknown>;
}

export interface ProviderMediaSendInput {
  to: string;
  kind: 'image' | 'video' | 'document' | 'audio';
  mediaUrl: string;
  caption?: string | null;
  filename?: string | null;
  replyToMessageId?: string | null;
}

export interface ProviderTemplateSendInput {
  to: string;
  templateName: string;
  language: string;
  params?: string[];
  template?: unknown;
  messageParams?: unknown;
  components?: unknown[];
  replyToMessageId?: string | null;
}

export interface ProviderInteractiveSendInput {
  to: string;
  payload: Record<string, unknown>;
  replyToMessageId?: string | null;
}

export interface ProviderConnectResult {
  connectionState: 'connecting' | 'connected' | 'action_required' | 'failed';
  phoneNumberId: string;
  displayPhoneNumber?: string | null;
  displayName?: string | null;
  wabaId?: string | null;
  externalSessionRef?: string | null;
  errorMessage?: string | null;
}

export interface QrPairingSessionResult {
  qrPayload: string;
  expiresAtIso: string;
  status: 'pending_qr' | 'scanned' | 'connected' | 'expired' | 'failed';
}

export interface ProviderHealthResult {
  healthy: boolean;
  connectionState:
    | 'connecting'
    | 'connected'
    | 'action_required'
    | 'token_expiring'
    | 'expired'
    | 'disconnected'
    | 'failed';
  checkedAtIso: string;
  errorMessage?: string | null;
  details?: Record<string, unknown>;
}

export interface NormalizedInboundMessageEvent {
  kind: 'message';
  providerKey: ProviderKey;
  accountId?: string;
  whatsappConfigId?: string;
  externalConnectionId: string; // e.g., phone_number_id
  externalMessageId: string;
  fromPhone: string;
  fromExternalUserId?: string | null;
  contactName?: string | null;
  timestampIso: string;
  contentType: 'text' | 'image' | 'video' | 'audio' | 'document' | 'interactive' | 'unknown';
  textBody?: string | null;
  mediaUrl?: string | null;
  mediaMimeType?: string | null;
  mediaFilename?: string | null;
  replyToExternalMessageId?: string | null;
  rawPayload?: Record<string, unknown>;
}

export interface NormalizedDeliveryStatusEvent {
  kind: 'status';
  providerKey: ProviderKey;
  externalConnectionId: string;
  externalMessageId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  statusAtIso: string;
  errorCode?: number | null;
  errorTitle?: string | null;
  errorDetails?: string | null;
}

export interface NormalizedConnectionStateEvent {
  kind: 'connection_state';
  providerKey: ProviderKey;
  externalConnectionId: string;
  connectionState: ProviderHealthResult['connectionState'];
  reason?: string | null;
}

export type NormalizedInboundEvent =
  | NormalizedInboundMessageEvent
  | NormalizedDeliveryStatusEvent
  | NormalizedConnectionStateEvent;

export interface MessagingProviderAdapter {
  readonly providerKey: ProviderKey;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;

  connect?(
    ctx: { accountId: string; userId: string },
    input: Record<string, unknown>
  ): Promise<ProviderConnectResult>;

  reconnect?(
    ctx: MessagingConnectionContext,
    input: Record<string, unknown>
  ): Promise<ProviderConnectResult>;

  disconnect(ctx: MessagingConnectionContext): Promise<void>;

  getConnectionStatus(
    ctx: MessagingConnectionContext
  ): Promise<ProviderHealthResult>;

  healthCheck(ctx: MessagingConnectionContext): Promise<ProviderHealthResult>;

  generateQrCode?(
    ctx: { accountId: string; userId: string; sessionId: string }
  ): Promise<QrPairingSessionResult>;

  sendText(
    ctx: MessagingConnectionContext,
    input: { to: string; text: string; replyToMessageId?: string | null }
  ): Promise<ProviderSendResult>;

  sendMedia?(
    ctx: MessagingConnectionContext,
    input: ProviderMediaSendInput
  ): Promise<ProviderSendResult>;

  sendTemplate?(
    ctx: MessagingConnectionContext,
    input: ProviderTemplateSendInput
  ): Promise<ProviderSendResult>;

  sendInteractive?(
    ctx: MessagingConnectionContext,
    input: ProviderInteractiveSendInput
  ): Promise<ProviderSendResult>;

  fetchHistory?(
    ctx: MessagingConnectionContext,
    cursor?: string | null
  ): Promise<{ events: NormalizedInboundMessageEvent[]; nextCursor: string | null }>;

  verifyWebhook?(
    request: Request,
    rawBody: string
  ): Promise<{ valid: boolean; reason?: string }>;

  parseWebhookEvents?(
    rawBody: string
  ): Promise<NormalizedInboundEvent[]>;
}
