import {
  sendInteractiveButtons,
  sendInteractiveList,
  sendMediaMessage,
  sendTemplateMessage,
  sendTextMessage,
  verifyPhoneNumber,
  type SendTemplateMessageArgs,
} from '@/lib/whatsapp/meta-api';
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive';
import { verifyMetaWebhookSignatureWithDetails } from '@/lib/whatsapp/webhook-signature';
import type {
  MessagingConnectionContext,
  MessagingProviderAdapter,
  NormalizedInboundEvent,
  ProviderCapabilities,
  ProviderHealthResult,
  ProviderInteractiveSendInput,
  ProviderMediaSendInput,
  ProviderSendResult,
  ProviderTemplateSendInput,
} from '../types';

export const META_CLOUD_CAPABILITIES: ProviderCapabilities = {
  supportsQrPairing: false,
  supportsCloudTemplates: true,
  supportsInteractiveMessages: true,
  supportsMediaSend: true,
  supportsHistorySync: false,
  supportsDeliveryReceipts: true,
  supportsAiAutoReply: true,
  supportsBroadcasts: true,
  supportsWebhookSignature: true,
  requires2faPinOnNewNumber: true,
};

export const metaCloudAdapter: MessagingProviderAdapter = {
  providerKey: 'meta_cloud',
  displayName: 'Meta WhatsApp Cloud API',
  capabilities: META_CLOUD_CAPABILITIES,

  async disconnect(_ctx: MessagingConnectionContext): Promise<void> {
    // Disconnecting in BusinzCalls revokes local active routing without
    // calling /deregister so Coexistence Business App numbers stay intact.
  },

  async getConnectionStatus(ctx: MessagingConnectionContext): Promise<ProviderHealthResult> {
    return this.healthCheck(ctx);
  },

  async healthCheck(ctx: MessagingConnectionContext): Promise<ProviderHealthResult> {
    const checkedAtIso = new Date().toISOString();
    try {
      const info = await verifyPhoneNumber({
        phoneNumberId: ctx.phoneNumberId,
        accessToken: ctx.accessToken,
      });
      return {
        healthy: true,
        connectionState: 'connected',
        checkedAtIso,
        details: {
          verified_name: info.verified_name ?? null,
          display_phone_number: info.display_phone_number ?? null,
          quality_rating: info.quality_rating ?? null,
        },
      };
    } catch (err) {
      return {
        healthy: false,
        connectionState: 'action_required',
        checkedAtIso,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  },

  async sendText(
    ctx: MessagingConnectionContext,
    input: { to: string; text: string; replyToMessageId?: string | null }
  ): Promise<ProviderSendResult> {
    const r = await sendTextMessage({
      phoneNumberId: ctx.phoneNumberId,
      accessToken: ctx.accessToken,
      to: input.to,
      text: input.text,
      contextMessageId: input.replyToMessageId ?? undefined,
    });
    return { externalMessageId: r.messageId };
  },

  async sendMedia(
    ctx: MessagingConnectionContext,
    input: ProviderMediaSendInput
  ): Promise<ProviderSendResult> {
    const r = await sendMediaMessage({
      phoneNumberId: ctx.phoneNumberId,
      accessToken: ctx.accessToken,
      to: input.to,
      kind: input.kind,
      link: input.mediaUrl,
      caption: input.caption ?? undefined,
      filename: input.filename ?? undefined,
      contextMessageId: input.replyToMessageId ?? undefined,
    });
    return { externalMessageId: r.messageId };
  },

  async sendTemplate(
    ctx: MessagingConnectionContext,
    input: ProviderTemplateSendInput
  ): Promise<ProviderSendResult> {
    const r = await sendTemplateMessage({
      phoneNumberId: ctx.phoneNumberId,
      accessToken: ctx.accessToken,
      to: input.to,
      templateName: input.templateName,
      language: input.language,
      params: input.params,
      template: input.template as SendTemplateMessageArgs['template'],
      messageParams: input.messageParams as SendTemplateMessageArgs['messageParams'],
      contextMessageId: input.replyToMessageId ?? undefined,
    });
    return { externalMessageId: r.messageId };
  },

  async sendInteractive(
    ctx: MessagingConnectionContext,
    input: ProviderInteractiveSendInput
  ): Promise<ProviderSendResult> {
    const payload = input.payload as unknown as InteractiveMessagePayload;
    if (payload.kind === 'buttons') {
      const r = await sendInteractiveButtons({
        phoneNumberId: ctx.phoneNumberId,
        accessToken: ctx.accessToken,
        to: input.to,
        bodyText: payload.body,
        headerText: payload.header,
        footerText: payload.footer,
        buttons: payload.buttons,
        contextMessageId: input.replyToMessageId ?? undefined,
      });
      return { externalMessageId: r.messageId };
    }
    const r = await sendInteractiveList({
      phoneNumberId: ctx.phoneNumberId,
      accessToken: ctx.accessToken,
      to: input.to,
      bodyText: payload.body,
      buttonLabel: payload.button_label,
      headerText: payload.header,
      footerText: payload.footer,
      sections: payload.sections,
      contextMessageId: input.replyToMessageId ?? undefined,
    });
    return { externalMessageId: r.messageId };
  },

  async verifyWebhook(
    request: Request,
    rawBody: string
  ): Promise<{ valid: boolean; reason?: string }> {
    const sig = request.headers.get('x-hub-signature-256');
    const res = verifyMetaWebhookSignatureWithDetails(rawBody, sig);
    return {
      valid: res.valid,
      reason: res.valid ? undefined : 'invalid_meta_signature',
    };
  },

  async parseWebhookEvents(rawBody: string): Promise<NormalizedInboundEvent[]> {
    let parsed: {
      entry?: Array<{
        changes?: Array<{
          field?: string;
          value?: {
            metadata?: { phone_number_id?: string };
            contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
            messages?: Array<{
              id?: string;
              from?: string;
              timestamp?: string;
              type?: string;
              text?: { body?: string };
              context?: { id?: string };
            }>;
            statuses?: Array<{
              id?: string;
              status?: string;
              timestamp?: string;
              errors?: Array<{ code?: number; title?: string; message?: string }>;
            }>;
          };
        }>;
      }>;
    };
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return [];
    }

    const events: NormalizedInboundEvent[] = [];
    for (const entry of parsed.entry ?? []) {
      for (const change of entry.changes ?? []) {
        if (change.field && change.field !== 'messages') continue;
        const value = change.value;
        if (!value) continue;
        const phoneNumberId = value.metadata?.phone_number_id || '';
        const contactNameByWa = new Map<string, string>();
        for (const c of value.contacts ?? []) {
          if (c.wa_id && c.profile?.name) contactNameByWa.set(c.wa_id, c.profile.name);
        }

        for (const m of value.messages ?? []) {
          if (!m.id || !m.from) continue;
          const tsMs = m.timestamp ? Number(m.timestamp) * 1000 : Date.now();
          const type =
            m.type === 'text' ||
            m.type === 'image' ||
            m.type === 'video' ||
            m.type === 'audio' ||
            m.type === 'document' ||
            m.type === 'interactive'
              ? m.type
              : 'unknown';
          events.push({
            kind: 'message',
            providerKey: 'meta_cloud',
            externalConnectionId: phoneNumberId,
            externalMessageId: m.id,
            fromPhone: m.from,
            fromExternalUserId: m.from,
            contactName: contactNameByWa.get(m.from) ?? null,
            timestampIso: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : new Date().toISOString(),
            contentType: type,
            textBody: m.text?.body ?? null,
            replyToExternalMessageId: m.context?.id ?? null,
            rawPayload: m as unknown as Record<string, unknown>,
          });
        }

        for (const s of value.statuses ?? []) {
          if (!s.id || !s.status) continue;
          if (
            s.status !== 'sent' &&
            s.status !== 'delivered' &&
            s.status !== 'read' &&
            s.status !== 'failed'
          ) {
            continue;
          }
          const tsMs = s.timestamp ? Number(s.timestamp) * 1000 : Date.now();
          const err = s.errors?.[0];
          events.push({
            kind: 'status',
            providerKey: 'meta_cloud',
            externalConnectionId: phoneNumberId,
            externalMessageId: s.id,
            status: s.status,
            statusAtIso: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : new Date().toISOString(),
            errorCode: err?.code ?? null,
            errorTitle: err?.title ?? null,
            errorDetails: err?.message ?? null,
          });
        }
      }
    }
    return events;
  },
};
