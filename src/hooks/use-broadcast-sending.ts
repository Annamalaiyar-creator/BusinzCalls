'use client';

import { useState } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { BATCH_SEND_ATTEMPTS, batchRetryDelayMs } from '@/lib/broadcast-retry';
import type { AudienceConfig } from '@/lib/broadcast-audience';
import type { DeliveryLeaseResult } from '@/lib/whatsapp/broadcast-delivery-lease';
import { BroadcastRecipient, Contact, MessageTemplate } from '@/types';
import { getT } from '@/lib/i18n/translate';

export type {
  AudienceConfig,
  CustomFieldFilter,
  CustomFieldOperator,
} from '@/lib/broadcast-audience';

/**
 * Variable mapping — each template placeholder (by key, usually "1",
 * "2", …) is resolved at send time. `field` maps to a built-in contact
 * field (name/phone/email/company); `custom_field` maps to a
 * contact_custom_values.value row keyed by the custom_fields.id stored
 * in `value`.
 */
export type VariableMapping =
  | { type: 'static'; value: string }
  | { type: 'field'; value: string }
  | { type: 'custom_field'; value: string };

interface BroadcastPayload {
  name: string;
  template: MessageTemplate;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  /**
   * Media URL for an IMAGE/VIDEO/DOCUMENT header. Required at send
   * time for media-header templates — Meta rejects the send without
   * it. Passed through as `messageParams.headerMediaUrl`; the builder
   * falls back to the template's stored URL only when this is empty.
   */
  headerMediaUrl?: string;
}

export type BroadcastSendInterruption = 'lease_lost' | 'lease_error';

export interface BroadcastSendOutcome {
  broadcastId: string;
  interruption: BroadcastSendInterruption | null;
}

interface UseBroadcastSendingReturn {
  createAndSendBroadcast: (
    payload: BroadcastPayload
  ) => Promise<BroadcastSendOutcome>;
  isProcessing: boolean;
  progress: number;
}

/**
 * Meta rate-limit buffer. 10 per batch + 1 s pause matches the spec
 * and keeps us comfortably under Meta's per-phone-number messaging
 * rate so a large broadcast never trips the upstream limiter.
 *
 * Note this shape when touching `RATE_LIMITS.broadcast`: a campaign is
 * many calls to `/api/whatsapp/broadcast`, not one. A 1 000-recipient
 * send is ~100 calls over several minutes, and a bucket sized for
 * "one call per campaign" throttles most of it away (issue #472).
 */
const SEND_BATCH_SIZE = 10;
const SEND_BATCH_DELAY_MS = 1000;

/** `broadcast_recipients` inserts are independent of the send rate. */
const INSERT_BATCH_SIZE = 200;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class DeliveryLeaseInterrupted extends Error {
  constructor(readonly interruption: BroadcastSendInterruption) {
    super(interruption);
  }
}

function heldLeaseOrThrow(result: DeliveryLeaseResult): string {
  if (result.status === 'held') return result.lease;
  if (result.status === 'error') {
    console.error('[broadcast] delivery lease renewal failed:', result.message);
  }
  throw new DeliveryLeaseInterrupted(
    result.status === 'lost' ? 'lease_lost' : 'lease_error'
  );
}

interface BroadcastApiResult {
  phone: string;
  status: 'sent' | 'failed';
  whatsapp_message_id?: string;
  error?: string;
}

/** contactId → (customFieldId → value). */
type CustomValueIndex = Map<string, Map<string, string>>;

/**
 * Per-contact resolution of custom-field placeholders. Static and
 * built-in-field mappings resolve synchronously; custom fields read
 * from a pre-built index to avoid N+1 queries during the send loop.
 */
export function resolveVariables(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>
): string[] {
  // Keys are typically "1","2",... — numeric-aware sort keeps
  // {{1}} before {{10}}.
  const keys = Object.keys(variables).sort((a, b) => {
    const an = Number(a);
    const bn = Number(b);
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
    return a.localeCompare(b);
  });

  return keys.map((key) => {
    const v = variables[key];
    if (v.type === 'static') return v.value;

    if (v.type === 'field') {
      const fieldMap: Record<string, string | undefined> = {
        name: contact.name,
        phone: contact.phone,
        email: contact.email,
        company: contact.company,
      };
      return fieldMap[v.value] ?? '';
    }

    // custom_field
    return customValues?.get(v.value) ?? '';
  });
}

export function useBroadcastSending(): UseBroadcastSendingReturn {
  const t = getT('Broadcasts.sending');
  const { accountId } = useAuth();
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);

  /**
   * Resolves audience contacts via the native API (including CSV contact creation).
   */
  async function resolveAudience(audience: AudienceConfig): Promise<Contact[]> {
    const res = await fetch('/api/whatsapp/broadcast/audience', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resolve', audience }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error || t('apiRequestFailed'));
    }
    const data = (await res.json()) as { contacts?: Contact[] };
    return data.contacts ?? [];
  }

  async function createAndSendBroadcast(
    payload: BroadcastPayload
  ): Promise<BroadcastSendOutcome> {
    setIsProcessing(true);
    setProgress(0);

    try {
      if (!accountId) {
        throw new Error(t('notLinkedToAccount'));
      }

      setProgress(5);
      const contacts = await resolveAudience(payload.audience);
      if (contacts.length === 0) {
        throw new Error(t('noContactsForAudience'));
      }

      setProgress(15);
      const createRes = await fetch('/api/whatsapp/broadcast/list', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          name: payload.name,
          template_name: payload.template.name,
          template_language: payload.template.language ?? 'en_US',
          template_variables: payload.variables,
          audience_filter: {
            type: payload.audience.type,
            tagIds: payload.audience.tagIds,
            customField: payload.audience.customField,
            excludeTagIds: payload.audience.excludeTagIds,
          },
          status: 'sending',
          total_recipients: contacts.length,
          contact_ids: contacts.map((c) => c.id),
        }),
      });
      const createdJson = (await createRes.json().catch(() => null)) as {
        broadcast?: { id: string };
        recipients?: BroadcastRecipient[];
        error?: string;
      } | null;

      if (!createRes.ok || !createdJson?.broadcast) {
        throw new Error(
          t('createBroadcastFailed', {
            error: createdJson?.error ?? t('unknownErrorLower'),
          })
        );
      }

      const broadcast = createdJson.broadcast;
      const recipients = createdJson.recipients ?? [];
      setProgress(30);

      let failedCount = 0;
      const totalRecipients = recipients.length;

      // Media-header templates (image/video/document) require a media
      // URL on every send. Collected in the personalize step and applied
      // to all recipients; falls back to the template's stored URL on the
      // server when omitted.
      const headerType = payload.template.header_type;
      const isMediaHeader =
        headerType === 'image' ||
        headerType === 'video' ||
        headerType === 'document';
      const headerMediaUrl = payload.headerMediaUrl?.trim();
      const messageParams =
        isMediaHeader && headerMediaUrl ? { headerMediaUrl } : undefined;

      let heldLease: string | null = null;
      const keepDeliveryLease = async () => {
        const res = await fetch('/api/whatsapp/broadcast/lease', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            heldLease === null
              ? { action: 'acquire', broadcastId: broadcast.id }
              : {
                  action: 'renew',
                  broadcastId: broadcast.id,
                  leaseToken: heldLease,
                }
          ),
        });
        if (!res.ok) {
          throw new Error(t('apiRequestFailed'));
        }
        const leaseResult = (await res.json()) as DeliveryLeaseResult;
        heldLease = heldLeaseOrThrow(leaseResult);
      };
      let interruption: BroadcastSendInterruption | null = null;

      for (let i = 0; i < recipients.length; i += SEND_BATCH_SIZE) {
        const batch = recipients.slice(i, i + SEND_BATCH_SIZE);

        const apiRecipients = batch
          .filter((r) => r.contact?.phone)
          .map((r) => ({
            phone: r.contact!.phone as string,
            // Read back off the row rather than re-resolved, so this
            // pass and any later resume send identical params.
            params: Array.isArray(r.template_params) ? r.template_params : [],
            ...(messageParams ? { messageParams } : {}),
          }));

        if (apiRecipients.length === 0) continue;

        try {
          await keepDeliveryLease();
        } catch (err) {
          if (!(err instanceof DeliveryLeaseInterrupted)) throw err;
          interruption = err.interruption;
          break;
        }

        try {
          // Send the batch, waiting out a 429 rather than writing the
          // whole batch off as failed. Only 429 is replayed — see
          // batchRetryDelayMs for why nothing else can be.
          let data: { error?: string; results?: BroadcastApiResult[] } = {};
          for (let attempt = 1; ; attempt++) {
            const res = await fetch('/api/whatsapp/broadcast', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                recipients: apiRecipients,
                template_name: payload.template.name,
                template_language: payload.template.language ?? 'en_US',
              }),
            });

            data = await res.json();
            if (res.ok) break;

            const retryIn =
              attempt < BATCH_SEND_ATTEMPTS
                ? batchRetryDelayMs(res.status, res.headers.get('Retry-After'))
                : null;
            if (retryIn === null) {
              throw new Error(data.error || t('apiRequestFailed'));
            }
            await sleep(retryIn);
            await keepDeliveryLease();
          }

          const resultsByPhone = new Map<string, BroadcastApiResult>();
          for (const r of (data.results ?? []) as BroadcastApiResult[]) {
            resultsByPhone.set(r.phone, r);
          }

          const recipientUpdates: Array<{
            id: string;
            status: string;
            sent_at?: string | null;
            whatsapp_message_id?: string | null;
            error_message?: string | null;
          }> = [];

          for (const recipient of batch) {
            const phone = recipient.contact?.phone;
            const result = phone ? resultsByPhone.get(phone) : undefined;

            if (!result) {
              failedCount++;
              recipientUpdates.push({
                id: recipient.id,
                status: 'failed',
                error_message: t('noPhoneOnContact'),
              });
              continue;
            }

            if (result.status === 'sent') {
              recipientUpdates.push({
                id: recipient.id,
                status: 'sent',
                sent_at: new Date().toISOString(),
                whatsapp_message_id: result.whatsapp_message_id ?? null,
                error_message: null,
              });
            } else {
              failedCount++;
              recipientUpdates.push({
                id: recipient.id,
                status: 'failed',
                error_message: result.error ?? t('unknownError'),
              });
            }
          }

          await fetch(`/api/whatsapp/broadcast/${encodeURIComponent(broadcast.id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ recipientUpdates }),
          });
        } catch (err) {
          if (err instanceof DeliveryLeaseInterrupted) {
            interruption = err.interruption;
            break;
          }
          const errMsg = err instanceof Error ? err.message : t('unknownError');
          const recipientUpdates = batch.map((recipient) => {
            failedCount++;
            return {
              id: recipient.id,
              status: 'failed',
              error_message: errMsg,
            };
          });
          await fetch(`/api/whatsapp/broadcast/${encodeURIComponent(broadcast.id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ recipientUpdates }),
          });
        }

        const progressPct =
          30 + Math.round(((i + batch.length) / totalRecipients) * 60);
        setProgress(progressPct);

        if (i + SEND_BATCH_SIZE < recipients.length) {
          await sleep(SEND_BATCH_DELAY_MS);
        }
      }

      // ── Step 5: Finalize status ───────────────────────────────────
      setProgress(95);
      if (!interruption) {
        const finalStatus = failedCount === totalRecipients ? 'failed' : 'sent';
        await fetch(`/api/whatsapp/broadcast/${encodeURIComponent(broadcast.id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ status: finalStatus, heldLease }),
        });
      }

      setProgress(100);
      return { broadcastId: broadcast.id, interruption };
    } finally {
      setIsProcessing(false);
    }
  }

  return { createAndSendBroadcast, isProcessing, progress };
}
