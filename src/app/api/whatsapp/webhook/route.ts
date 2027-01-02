import { NextResponse, after } from 'next/server';
import { query, withTenantTransaction } from '@/lib/db/pool';
import { isMockedPool, runServiceQuery, runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { writeTenantFile } from '@/lib/storage/native-storage';
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption';
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api';
import {
  mirrorInboundMedia,
  type MirrorStorage,
} from '@/lib/whatsapp/mirror-inbound-media';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import {
  hasUsableIdentity,
  identityDisplayName,
  resolveInboundIdentity,
  type WaContactPayload,
  type WaIdentity,
} from '@/lib/whatsapp/wa-identity';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { reopenClosedConversation } from '@/lib/conversations/reopen';
import { claimFirstInboundMessage } from '@/lib/conversations/first-inbound';
import {
  verifyMetaWebhookSignatureWithDetails,
  verifyTokenMatches,
} from '@/lib/whatsapp/webhook-signature';
import { readCappedBody } from '@/lib/whatsapp/webhook-body';
import {
  isMetaTestPhoneNumberId,
  recordWebhookLog,
  sanitizeWebhookSummary,
} from '@/lib/whatsapp/webhook-logs';
import {
  resumeAwaitingReply,
  runAutomationsForTrigger,
} from '@/lib/automations/engine';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import { processBusinessEcho } from '@/lib/whatsapp/business-echo';
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply';
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver';
import {
  applyBroadcastRecipientStatus,
  flagBroadcastReply,
} from '@/lib/whatsapp/broadcast-recipient-webhook';
import {
  handleTemplateWebhookChange,
  isTemplateWebhookField,
} from '@/lib/whatsapp/template-webhook';
import { applyMessageStatus } from '@/lib/whatsapp/message-status-sync';
import { handleMetaCallsWebhookEvent } from '@/lib/voice/whatsapp-calling';

// The `after()` callback in POST runs within this route's max duration.
// Inbound processing can fan out to per-media Meta verification calls, so
// give it headroom beyond the platform default (Vercel clamps this to the
// plan's ceiling). Tune as needed.
export const maxDuration = 60;

function createNativeMirrorStorage(accountId: string): MirrorStorage {
  const urls = new Map<string, string>();
  return {
    from(bucket: string) {
      return {
        async upload(path: string, body: Uint8Array | Buffer, options: { contentType: string }) {
          try {
            const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
            const saved = await writeTenantFile({
              accountId,
              bucket,
              originalName: path.split('/').pop() || 'media.bin',
              mimeType: options.contentType || 'application/octet-stream',
              bytes,
            });
            const { rows } = await query<{ id: string }>(
              `INSERT INTO public.stored_files (
                 account_id, bucket, storage_key, original_name, mime_type, size_bytes
               ) VALUES ($1, $2, $3, $4, $5, $6)
               RETURNING id`,
              [
                accountId,
                bucket,
                saved.storageKey,
                path.split('/').pop() || 'media.bin',
                options.contentType || 'application/octet-stream',
                saved.sizeBytes,
              ]
            );
            const origin = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/+$/, '') || '';
            urls.set(path, `${origin}/api/native-storage/${rows[0].id}`);
            return { error: null };
          } catch (err) {
            return { error: { message: err instanceof Error ? err.message : String(err) } };
          }
        },
        getPublicUrl(path: string) {
          return { data: { publicUrl: urls.get(path) ?? '' } };
        },
      };
    },
  };
}

interface WhatsAppMessage {
  id: string;
  /**
   * Sender's phone number. **Optional since Meta's username rollout** —
   * a sender who has adopted a WhatsApp username and has no recent
   * interaction history with this business arrives with no phone number
   * at all, identified only by `from_user_id` (issue #519). See
   * `@/lib/whatsapp/wa-identity`.
   */
  from?: string;
  /** Sender's business-scoped user ID (BSUID). */
  from_user_id?: string;
  /** Sender's portfolio-level BSUID. */
  from_parent_user_id?: string;
  timestamp: string;
  type: string;
  text?: { body: string };
  image?: { id: string; mime_type: string; caption?: string };
  video?: { id: string; mime_type: string; caption?: string };
  document?: {
    id: string;
    mime_type: string;
    filename?: string;
    caption?: string;
  };
  audio?: { id: string; mime_type: string };
  sticker?: { id: string; mime_type: string };
  location?: {
    latitude: number;
    longitude: number;
    name?: string;
    address?: string;
  };
  reaction?: { message_id: string; emoji: string };
  /**
   * Set when the customer taps a button or list row on an interactive
   * message we sent. `button_reply.id` / `list_reply.id` is whatever id
   * we put on the button/row when sending — the Flows engine uses this
   * to advance the per-contact run.
   */
  interactive?: {
    type: 'button_reply' | 'list_reply' | 'call_permission_reply';
    button_reply?: { id: string; title: string };
    list_reply?: { id: string; title: string; description?: string };
    call_permission_reply?: {
      response?: string;
      is_permanent?: boolean;
      expiration_timestamp?: number;
    };
  };
  /**
   * Set when the customer taps a QUICK_REPLY button on a *template*
   * message — a broadcast, or any template send. Meta uses a different
   * envelope from `interactive` above: `type: 'button'`, the label in
   * `button.text`, and the payload configured on the template's button
   * in `button.payload` (Meta's own template editor doesn't ask for a
   * payload and mirrors the label into it).
   */
  button?: { text?: string; payload?: string };
  /** Present when the customer swipe-replies to one of our messages. */
  context?: { id: string };
  /**
   * Why Meta could not hand this message over. Set on a `type:
   * 'unsupported'` delivery — a view-once photo, a poll, a disappearing
   * message, or anything sent from an old or unofficial WhatsApp build.
   * The content is NOT included on such a delivery and cannot be fetched
   * afterwards, so this reason is the only thing there is to keep.
   */
  errors?: MetaError[];
}

/**
 * One entry of an `errors` array, as Meta sends it. Appears on a failed
 * *status* (why our outbound message bounced) and on an inbound *message*
 * Meta could not hand over — a `type: 'unsupported'` delivery carries the
 * reason here and no content at all.
 */
interface MetaError {
  code: number;
  title: string;
  message?: string;
  error_data?: { details?: string };
  href?: string;
}

interface WhatsAppWebhookEntry {
  id: string;
  changes: Array<{
    value: {
      messaging_product: string;
      metadata: {
        display_phone_number: string;
        phone_number_id: string;
      };
      contacts?: Array<{
        profile: { name?: string; username?: string };
        /** Absent for a username-only sender — see WhatsAppMessage.from. */
        wa_id?: string;
        user_id?: string;
        parent_user_id?: string;
      }>;
      messages?: WhatsAppMessage[];
      statuses?: Array<{
        id: string;
        status: string;
        timestamp: string;
        recipient_id: string;
        /**
         * Only present when `status === 'failed'`. Meta's reason for the
         * failure — `code` is a stable numeric error code (e.g. 131049),
         * `title` a short label, `error_data.details` the human-readable
         * explanation. See #535.
         */
        errors?: MetaError[];
      }>;
    };
    field: string;
  }>;
}

// GET - Webhook verification
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const mode = searchParams.get('hub.mode');
    const challenge = searchParams.get('hub.challenge');
    const verifyToken = searchParams.get('hub.verify_token');

    if (mode !== 'subscribe' || !challenge || !verifyToken) {
      return NextResponse.json(
        { error: 'Missing verification parameters' },
        { status: 400 }
      );
    }

    let configs: Array<{ id: string; verify_token: string | null }>;
    try {
      const res = isMockedPool()
        ? await query<{ id: string; verify_token: string | null }>(
            `SELECT id, verify_token FROM public.whatsapp_config`
          )
        : await runServiceQuery<{ id: string; verify_token: string | null }>(
            'webhook',
            `SELECT id, verify_token FROM public.lookup_whatsapp_verify_tokens()`
          );
      configs = res.rows;
    } catch (configError) {
      console.error('Error fetching configs for verification:', configError);
      return NextResponse.json(
        { error: 'Verification failed' },
        { status: 403 }
      );
    }

    let matchedConfig: { id: string; verify_token: string | null } | null = null;
    for (const config of configs) {
      if (!config.verify_token) continue;
      try {
        if (verifyTokenMatches(decrypt(config.verify_token), verifyToken)) {
          matchedConfig = config;
          break;
        }
      } catch {
        // Malformed / wrong-key token row — skip it and keep checking.
      }
    }

    if (matchedConfig) {
      if (matchedConfig.verify_token && isLegacyFormat(matchedConfig.verify_token)) {
        const upgradePromise = isMockedPool()
          ? query(
              `UPDATE public.whatsapp_config SET verify_token = $1 WHERE id = $2`,
              [encrypt(verifyToken), matchedConfig.id]
            )
          : runServiceQuery(
              'webhook',
              `SELECT public.upgrade_whatsapp_verify_token($2, $1)`,
              [encrypt(verifyToken), matchedConfig.id]
            );
        void upgradePromise.catch((error) => {
          console.warn(
            '[webhook] verify_token GCM upgrade failed:',
            error instanceof Error ? error.message : error
          );
        });
      }
      // Return challenge as plain text
      return new Response(challenge, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      });
    }

    return NextResponse.json(
      { error: 'Verification token mismatch' },
      { status: 403 }
    );
  } catch (error) {
    console.error('Error in webhook GET verification:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// POST - Receive messages
export async function POST(request: Request) {
  // Read raw body first so we can HMAC-verify the exact bytes Meta
  // signed. request.json() would re-encode and break the signature.
  const rawBody = await readCappedBody(request);
  if (rawBody === null) {
    console.warn('[webhook] rejected oversized payload');
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
  }
  const signature = request.headers.get('x-hub-signature-256');

  const sigCheck = verifyMetaWebhookSignatureWithDetails(rawBody, signature);
  if (!sigCheck.valid) {
    // 401 (not 200) — we want Meta's delivery dashboard to show failures
    // loudly if a misconfiguration causes signatures to stop matching,
    // rather than silently eating events.
    console.warn('[webhook] rejected request with invalid signature');
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }

  let body: { entry?: WhatsAppWebhookEntry[] };
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  // Process AFTER the response so we ack Meta within their ~20s timeout
  // (a slow ack triggers Meta retries + duplicate inserts), while still
  // guaranteeing the work runs to completion.
  //
  // This MUST use `after()` rather than a detached `processWebhook(body)`
  // promise: on serverless platforms (we run on Vercel) the function can
  // be frozen or terminated the moment the response is sent, so a floating
  // promise's DB writes are not guaranteed to finish. That dropped a
  // non-deterministic *subset* of inbound messages — contacts/conversations
  // were created but the message insert never landed, leaving conversations
  // that show in the inbox with an empty thread, and no logs to explain it
  // (see issue #301). `after()` hands the callback to the runtime, which
  // keeps the function alive until it resolves (within the route's
  // maxDuration).
  after(async () => {
    try {
      await processWebhook(body, sigCheck);
    } catch (error) {
      console.error('Error processing webhook:', error);
    }
  });

  return NextResponse.json({ status: 'received' }, { status: 200 });
}

async function resolveAccountForPhoneNumber(
  phoneNumberId: string | undefined
): Promise<string | null> {
  if (!phoneNumberId) return null;
  let data: Array<{ account_id: string }>;
  try {
    const res = isMockedPool()
      ? await query<{ account_id: string }>(
          `SELECT account_id FROM public.whatsapp_config WHERE phone_number_id = $1`,
          [phoneNumberId]
        )
      : await runServiceQuery<{ account_id: string }>(
          'webhook',
          `SELECT account_id FROM public.resolve_account_for_phone_number($1)`,
          [phoneNumberId]
        );
    data = res.rows;
  } catch (error) {
    console.error(
      'Error resolving account for status update:',
      phoneNumberId,
      error
    );
    return null;
  }
  if (data.length !== 1) {
    console.error(
      `Status update for phone_number_id ${phoneNumberId} matched ${data.length} configs; message statuses skipped`
    );
    return null;
  }
  return data[0].account_id;
}

function metaTimestampToIso(timestamp: string): string | null {
  const seconds = Number.parseInt(timestamp, 10);
  return Number.isFinite(seconds)
    ? new Date(seconds * 1000).toISOString()
    : null;
}

async function processWebhook(
  body: { entry?: WhatsAppWebhookEntry[] },
  sigCheck?: { matchedAppIds: string[]; appSecretsConfigured: Record<string, string> }
) {
  if (!body.entry) return;

  for (const entry of body.entry) {
    for (const change of entry.changes) {
      // Template-lifecycle events (status / quality / components
      // updates from Meta) come in on a different change.field and
      // have a different value shape — route them through the
      // dedicated handler. Skip the messaging branches below so we
      // don't try to read message-shaped fields off a template event.
      // `entry.id` is the WABA id for template events — the handler
      // needs it to resolve the owning account when the template has
      // no local row yet (#534).
      if (isTemplateWebhookField(change.field)) {
        await handleTemplateWebhookChange({
          field: change.field,
          value: change.value as unknown,
          wabaId: entry.id,
        });
        await recordWebhookLog({
          accountId: null,
          field: change.field,
          eventType: 'template',
          isTest: false,
          isDryRun: false,
          status: 'processed',
          summary: sanitizeWebhookSummary(change.field, change.value),
        });
        continue;
      }

      const value = change.value;

      if (
        change.field &&
        change.field !== 'messages' &&
        change.field !== 'smb_message_echoes' &&
        change.field !== 'smb_app_state_sync'
      ) {
        const pnId = value?.metadata?.phone_number_id;
        const matchedAccountId = await resolveAccountForPhoneNumber(pnId);
        const isDryRun = process.env.WHATSAPP_DRY_RUN === 'true';
        if (change.field === 'calls' && matchedAccountId && !isDryRun) {
          const cfgRows = pnId
            ? await runServiceQuery<{ id: string }>(
                'worker',
                `SELECT id FROM public.whatsapp_config WHERE account_id = $1 AND phone_number_id = $2 LIMIT 1`,
                [matchedAccountId, pnId]
              ).catch(() => ({ rows: [] as { id: string }[] }))
            : { rows: [] as { id: string }[] };
          const callResult = await runWithTenantScopeSafe(
            { accountId: matchedAccountId },
            () =>
              handleMetaCallsWebhookEvent(
                matchedAccountId,
                cfgRows.rows[0]?.id ?? null,
                value as unknown as Record<string, unknown>
              )
          );
          await recordWebhookLog({
            accountId: matchedAccountId,
            phoneNumberId: pnId ?? null,
            field: change.field,
            eventType: 'call',
            isTest: isMetaTestPhoneNumberId(pnId),
            isDryRun: false,
            status: callResult.processed > 0 ? 'processed' : 'unhandled_field',
            summary: sanitizeWebhookSummary(change.field, value),
          });
          continue;
        }
        await recordWebhookLog({
          accountId: matchedAccountId,
          phoneNumberId: pnId ?? null,
          field: change.field,
          eventType: change.field === 'calls' ? 'call' : 'unknown',
          isTest: isMetaTestPhoneNumberId(pnId) || !matchedAccountId,
          isDryRun,
          status: 'unhandled_field',
          summary: sanitizeWebhookSummary(change.field, value),
        });
        continue;
      }

      if (value.statuses) {
        const statusAccountId = await resolveAccountForPhoneNumber(
          value.metadata?.phone_number_id
        );
        const runStatuses = async () => {
          for (const status of value.statuses!) {
            await handleStatusUpdate(status, statusAccountId);
          }
        };
        if (statusAccountId) {
          await runWithTenantScopeSafe({ accountId: statusAccountId }, runStatuses);
        } else {
          await runStatuses();
        }
        await recordWebhookLog({
          accountId: statusAccountId,
          phoneNumberId: value.metadata?.phone_number_id ?? null,
          field: change.field || 'messages',
          eventType: 'status',
          isTest:
            isMetaTestPhoneNumberId(value.metadata?.phone_number_id) ||
            !statusAccountId,
          isDryRun: process.env.WHATSAPP_DRY_RUN === 'true',
          status: statusAccountId ? 'processed' : 'ignored_unmatched',
          summary: sanitizeWebhookSummary(change.field || 'messages', value),
        });
      }

      if (change.field === 'smb_message_echoes' || change.field === 'smb_app_state_sync') {
        const echoPhoneId = value?.metadata?.phone_number_id;
        if (!echoPhoneId) continue;
        const echoAcct = isMockedPool() ? null : await resolveAccountForPhoneNumber(echoPhoneId);
        if (!isMockedPool() && !echoAcct) continue;
        const runEcho = async () => {
        const { rows: echoCfgRows } = await query<{
          id: string;
          account_id: string;
          user_id: string;
          is_active?: boolean;
          waba_id?: string | null;
          meta_app_id?: string | null;
          history_sync_consent?: boolean;
        }>(
          `SELECT id, account_id, user_id, COALESCE(is_active, true) AS is_active,
                  waba_id, meta_app_id, COALESCE(history_sync_consent, false) AS history_sync_consent
           FROM public.whatsapp_config
           WHERE phone_number_id = $1`,
          [echoPhoneId]
        );
        if (echoCfgRows.length !== 1) return;
        const echoCfg = echoCfgRows[0];
        if (entry.id && echoCfg.waba_id && entry.id !== echoCfg.waba_id) return;
        if (
          echoCfg.meta_app_id &&
          sigCheck?.appSecretsConfigured[echoCfg.meta_app_id] &&
          !sigCheck.matchedAppIds.includes(echoCfg.meta_app_id)
        ) {
          return;
        }
        if (echoCfg.is_active === false) return;

        const echoList = (value as { message_echoes?: Array<{ id?: string; to?: string; timestamp?: string; type?: string; text?: { body?: string } }> }).message_echoes;
        if (change.field === 'smb_message_echoes' && Array.isArray(echoList)) {
          for (const echo of echoList) {
            await processBusinessEcho(echo, echoCfg.account_id, echoCfg.user_id, echoCfg.id);
          }
        }
        await recordWebhookLog({
          accountId: echoCfg.account_id,
          phoneNumberId: echoPhoneId,
          field: change.field,
          eventType: 'message',
          isTest: false,
          isDryRun: false,
          status: 'processed',
          summary: sanitizeWebhookSummary(change.field, value),
        });
        };
        if (echoAcct) {
          await runWithTenantScopeSafe({ accountId: echoAcct }, runEcho);
        } else {
          await runEcho();
        }
        continue;
      }

      if (!value.messages || !value.contacts) continue;

      const phoneNumberId = value.metadata.phone_number_id;

      if (isMetaTestPhoneNumberId(phoneNumberId)) {
        await recordWebhookLog({
          accountId: null,
          phoneNumberId,
          field: change.field || 'messages',
          eventType: 'message',
          isTest: true,
          isDryRun: false,
          status: 'ignored_unmatched',
          summary: sanitizeWebhookSummary(change.field || 'messages', value),
        });
        continue;
      }

      const inboundMessages = value.messages;
      const inboundContacts = value.contacts;
      const resolvedMsgAcct = isMockedPool()
        ? null
        : await resolveAccountForPhoneNumber(phoneNumberId);
      if (!isMockedPool() && !resolvedMsgAcct) {
        console.error('No config found for phone_number_id:', phoneNumberId);
        continue;
      }
      const runInbound = async () => {
      let configRows: Array<{
        id?: string;
        account_id: string;
        user_id: string;
        access_token: string;
        dry_run_mode: boolean;
        messaging_automation_enabled: boolean;
        mirror_inbound_media: boolean;
        is_active?: boolean;
        waba_id?: string | null;
        meta_app_id?: string | null;
      }>;
      try {
        const res = await query<{
          id?: string;
          account_id: string;
          user_id: string;
          access_token: string;
          dry_run_mode: boolean;
          messaging_automation_enabled: boolean;
          mirror_inbound_media: boolean;
          is_active?: boolean;
          waba_id?: string | null;
          meta_app_id?: string | null;
        }>(
          `SELECT id, account_id, user_id, access_token, dry_run_mode,
                  messaging_automation_enabled, mirror_inbound_media,
                  COALESCE(is_active, true) AS is_active,
                  waba_id,
                  meta_app_id
           FROM public.whatsapp_config
           WHERE phone_number_id = $1`,
          [phoneNumberId]
        );
        configRows = res.rows;
      } catch (configError) {
        console.error(
          'Error fetching whatsapp_config for phone_number_id:',
          phoneNumberId,
          configError
        );
        return;
      }

      if (configRows.length === 0) {
        console.error('No config found for phone_number_id:', phoneNumberId);
        await recordWebhookLog({
          accountId: null,
          phoneNumberId,
          field: change.field || 'messages',
          eventType: 'message',
          isTest: true,
          isDryRun: false,
          status: 'ignored_unmatched',
          summary: sanitizeWebhookSummary(change.field || 'messages', value),
        });
        return;
      }

      if (configRows.length > 1) {
        console.error(
          `Multiple configs (${configRows.length}) found for phone_number_id:`,
          phoneNumberId,
          '— inbound message dropped. Resolve duplicates so each number maps to a single account.',
          'Account owners:',
          configRows.map(
            (r) => `${r.account_id} (admin ${r.user_id})`
          )
        );
        return;
      }

      const config = configRows[0];

      if (entry.id && config.waba_id && entry.id !== config.waba_id) {
        console.warn(
          `[webhook] rejected message for phone_number_id ${phoneNumberId}: entry WABA ${entry.id} does not match configured waba_id ${config.waba_id}`
        );
        return;
      }

      if (
        config.meta_app_id &&
        sigCheck?.appSecretsConfigured[config.meta_app_id] &&
        !sigCheck.matchedAppIds.includes(config.meta_app_id)
      ) {
        console.warn(
          `[webhook] rejected message for phone_number_id ${phoneNumberId}: signature did not match configured meta_app_id ${config.meta_app_id}`
        );
        return;
      }

      if (config.is_active === false) {
        await recordWebhookLog({
          accountId: config.account_id,
          phoneNumberId,
          field: change.field || 'messages',
          eventType: 'message',
          isTest: false,
          isDryRun: false,
          status: 'ignored_disabled',
          summary: sanitizeWebhookSummary(change.field || 'messages', value),
        });
        return;
      }

      if (
        config.dry_run_mode === true ||
        process.env.WHATSAPP_DRY_RUN === 'true'
      ) {
        await recordWebhookLog({
          accountId: config.account_id,
          phoneNumberId,
          field: change.field || 'messages',
          eventType: 'message',
          isTest: false,
          isDryRun: true,
          status: 'dry_run',
          summary: sanitizeWebhookSummary(change.field || 'messages', value),
        });
        return;
      }

      const decryptedAccessToken = decrypt(config.access_token);
      const automationEnabled = config.messaging_automation_enabled !== false;

      for (let i = 0; i < inboundMessages.length; i++) {
        const message = inboundMessages[i];
        const contact = inboundContacts[i] || inboundContacts[0];

        await processMessage(
          message,
          contact,
          config.account_id,
          config.user_id,
          decryptedAccessToken,
          config.mirror_inbound_media !== false,
          automationEnabled,
          config.id ?? null
        );
      }

      if (config.id) {
        await query(
          `UPDATE public.whatsapp_config
           SET last_activity_at = now(), webhook_health = 'healthy'
           WHERE id = $1`,
          [config.id]
        ).catch(() => {});
      }

      await recordWebhookLog({
        accountId: config.account_id,
        phoneNumberId,
        field: change.field || 'messages',
        eventType: 'message',
        isTest: false,
        isDryRun: false,
        status: 'processed',
        summary: sanitizeWebhookSummary(change.field || 'messages', value),
      });
      };
      if (resolvedMsgAcct) {
        await runWithTenantScopeSafe({ accountId: resolvedMsgAcct }, runInbound);
      } else {
        await runInbound();
      }
    }
  }
}

async function handleStatusUpdate(
  status: {
    id: string;
    status: string;
    timestamp: string;
    recipient_id: string;
    errors?: MetaError[];
  },
  accountId: string | null
) {
  // Meta's reason for a failed send (#535). Only read on `failed`; a
  // later non-failed status for the same wamid leaves the error
  // columns alone rather than clearing them, so the reason survives.
  const failure =
    status.status === 'failed' && status.errors?.[0]
      ? {
          code: status.errors[0].code,
          title: status.errors[0].title,
          details: status.errors[0].error_data?.details ?? null,
        }
      : null;

  if (failure) {
    console.warn(
      `WhatsApp message ${status.id} failed: [${failure.code}] ${failure.title}` +
        (failure.details ? ` — ${failure.details}` : '')
    );
  }

  const advancedMessages = accountId
    ? await applyMessageStatus(accountId, {
        wamid: status.id,
        status: status.status,
        failure,
        statusAt: metaTimestampToIso(status.timestamp),
      })
    : [];

  await applyBroadcastRecipientStatus({
    whatsappMessageId: status.id,
    status: status.status,
    occurredAt: new Date(parseInt(status.timestamp) * 1000).toISOString(),
    failure,
  });

  if (!accountId) return;
  for (const advanced of advancedMessages) {
    await dispatchWebhookEvent(
      accountId,
      'message.status_updated',
      {
        whatsapp_message_id: status.id,
        conversation_id: advanced.conversation_id,
        status: status.status,
      }
    );
  }
}

async function flagBroadcastReplyIfAny(accountId: string, contactId: string) {
  try {
    await flagBroadcastReply(accountId, contactId);
  } catch (err) {
    console.error('flagBroadcastReplyIfAny failed:', err);
  }
}

async function lookupInternalIdByMetaId(
  metaId: string,
  conversationId: string
): Promise<string | null> {
  try {
    const { rows } = await query<{ id: string }>(
      `SELECT id FROM public.messages
       WHERE message_id = $1 AND conversation_id = $2
       LIMIT 1`,
      [metaId, conversationId]
    );
    return rows[0]?.id ?? null;
  } catch (error) {
    console.error(
      '[webhook] lookupInternalIdByMetaId failed:',
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

/**
 * Persist an inbound reaction. WhatsApp reactions are not new messages —
 * they're per-(target, actor) state. We upsert / delete on
 * `message_reactions`, never write a row into `messages`.
 *
 * Best-effort: a missing parent (we never received it) is logged and
 * skipped so the webhook still acks 200 to Meta.
 */
async function handleReaction(
  accountId: string,
  message: WhatsAppMessage,
  conversationId: string,
  contactId: string
) {
  const reaction = message.reaction;
  if (!reaction?.message_id) return;

  const targetInternalId = await lookupInternalIdByMetaId(
    reaction.message_id,
    conversationId
  );
  if (!targetInternalId) {
    console.warn(
      '[webhook] reaction target message not found; skipping',
      reaction.message_id
    );
    return;
  }

  if (!reaction.emoji) {
    try {
      await withTenantTransaction({ accountId }, (client) =>
        client.query(
          `DELETE FROM public.message_reactions
           WHERE message_id = $1 AND actor_type = 'customer' AND actor_id = $2`,
          [targetInternalId, contactId]
        )
      );
    } catch (delError) {
      console.error(
        '[webhook] reaction delete failed:',
        delError instanceof Error ? delError.message : delError
      );
    }
    return;
  }

  try {
    await withTenantTransaction({ accountId }, (client) =>
      client.query(
        `INSERT INTO public.message_reactions (
           message_id, conversation_id, actor_type, actor_id, emoji
         ) VALUES ($1, $2, 'customer', $3, $4)
         ON CONFLICT (message_id, actor_type, actor_id)
         DO UPDATE SET emoji = EXCLUDED.emoji`,
        [targetInternalId, conversationId, contactId, reaction.emoji]
      )
    );
  } catch (upsertError) {
    console.error(
      '[webhook] reaction upsert failed:',
      upsertError instanceof Error ? upsertError.message : upsertError
    );
  }
}

async function processMessage(
  message: WhatsAppMessage,
  contact: WaContactPayload | undefined,
  // Tenancy. Resolved from the matched whatsapp_config row; every
  // contact / conversation / message row created downstream is
  // stamped with this so any member of the account can see it.
  accountId: string,
  // Sender-of-record for inserts that need a NOT NULL user_id FK
  // (contacts, conversations). Always the admin who saved the
  // WhatsApp config; the choice is arbitrary post-017 but stable.
  configOwnerUserId: string,
  accessToken: string,
  // Per-account opt-out for the inbound-media mirror (migration 039).
  // See parseMessageContent for what it turns off.
  mirrorMedia: boolean,
  // Per-account opt-in for messaging automation (flows, automations,
  // AI auto-reply). Defaults to false in migration 066 so automatic
  // replies remain disabled until explicitly enabled.
  automationEnabled = true,
  whatsappConfigId: string | null = null
) {
  // Phone number OR business-scoped user ID — Meta sends only the
  // latter for a sender who has adopted a WhatsApp username (#519).
  const identity = resolveInboundIdentity(message, contact);
  if (!hasUsableIdentity(identity)) {
    // Neither key present. Creating a row anyway would mean an
    // unreachable contact that can never be matched again, so drop the
    // delivery loudly instead of silently accumulating them.
    console.error(
      '[webhook] inbound message carries neither a phone number nor a BSUID; skipping:',
      message.id
    );
    return;
  }

  // Find or create contact
  const contactOutcome = await findOrCreateContact(
    accountId,
    configOwnerUserId,
    identity
  );
  if (!contactOutcome) return;
  const contactRecord = contactOutcome.contact;

  // Find or create conversation scoped to this WhatsApp connection
  const convResult = await findOrCreateConversation(
    accountId,
    configOwnerUserId,
    contactRecord.id,
    whatsappConfigId
  );
  if (!convResult) return;
  const conversation = convResult.conversation;

  // Emit conversation.created as soon as the thread is opened — BEFORE
  // the reaction short-circuit below — so a conversation first opened by
  // a reaction still fires the event, and a subscriber always sees the
  // thread open before its first message.received.
  if (convResult.created) {
    await dispatchWebhookEvent(
      accountId,
      'conversation.created',
      {
        conversation_id: conversation.id,
        contact_id: contactRecord.id,
      }
    );
  }

  // Reactions short-circuit here — they aren't messages. We never insert
  // into `messages`, never bump unread_count, never update last_message_text.
  // Done before parseMessageContent so the media-URL fetch is skipped.
  if (message.type === 'reaction') {
    await handleReaction(accountId, message, conversation.id, contactRecord.id);
    return;
  }

  // Persist Meta call permission approvals/declines sent as interactive replies.
  if (message.interactive?.type === 'call_permission_reply') {
    const cpr = message.interactive.call_permission_reply;
    const response = String(cpr?.response ?? '').toLowerCase();
    const granted = response === 'accept' || response === 'granted';
    const isPermanent = Boolean(cpr?.is_permanent);
    const expTs = Number(cpr?.expiration_timestamp ?? 0);
    const expiresIso =
      granted && !isPermanent
        ? expTs > 0
          ? new Date(expTs * 1000).toISOString()
          : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
        : null;
    await runServiceQuery(
      'worker',
      `UPDATE public.contacts
       SET call_permission_status = $3,
           call_permission_permanent = $4,
           call_permission_expires_at = $5
       WHERE id = $1 AND account_id = $2`,
      [conversation.contact_id, accountId, granted ? 'granted' : 'denied', isPermanent, expiresIso]
    ).catch((e) => console.error('[webhook] call_permission_reply update failed:', e));
  }

  // Parse message content based on type
  const {
    contentText,
    mediaUrl,
    mediaType,
    interactiveReplyId,
    errorCode,
    errorTitle,
    errorDetails,
  } = await parseMessageContent(
    message,
    accessToken,
    mirrorMedia ? { accountId } : null
  );

  // Resolve swipe-reply context if present. A missing parent is fine —
  // we just store NULL and the UI renders the message without a quote.
  let replyToInternalId: string | null = null;
  if (message.context?.id) {
    replyToInternalId = await lookupInternalIdByMetaId(
      message.context.id,
      conversation.id
    );
    if (!replyToInternalId) {
      console.warn(
        '[webhook] reply context parent not found:',
        message.context.id
      );
    }
  }

  // Insert message — field names MUST match the messages table schema
  // (see supabase/migrations/001_initial_schema.sql):
  //   conversation_id, sender_type, content_type, content_text,
  //   media_url, media_type, template_name, message_id, status,
  //   created_at

  // The messages.content_type CHECK constraint (widened in migration 010
  // to add 'interactive' for button/list taps) allows:
  //   text, image, document, audio, video, location, template, interactive
  // Map incoming WhatsApp types that aren't in that list to the closest
  // allowed value so the INSERT doesn't fail with a constraint error.
  const ALLOWED_CONTENT_TYPES = new Set([
    'text',
    'image',
    'document',
    'audio',
    'video',
    'location',
    'template',
    'interactive',
  ]);
  const contentType = ALLOWED_CONTENT_TYPES.has(message.type)
    ? message.type
    : message.type === 'sticker'
      ? 'image' // stickers are images
      : message.type === 'button'
        ? 'interactive' // template quick-reply tap (issue #478)
        : 'text'; // reaction, unknown → text fallback

  const receivedAt = new Date(parseInt(message.timestamp) * 1000).toISOString();

  // Idempotent insert. Meta retries webhook deliveries (a slow ack, a
  // transient 5xx), and each retry replays the exact same message.id. The
  // unique index on (conversation_id, message_id) added in migration 037
  // makes a replay conflict; `ignoreDuplicates` turns that into an ON
  // CONFLICT DO NOTHING, and the `.select()` then returns the inserted row
  // ONLY on a genuine first insert — an empty result means this delivery
  // was a replay. This is the single idempotency boundary that must sit
  // BEFORE the unread bump and all downstream fan-out below (issue #367).
  let insertedRows: Array<{ id: string }>;
  try {
    const res = await query<{ id: string }>(
      `INSERT INTO public.messages (
         conversation_id, whatsapp_config_id, sender_type, content_type, content_text,
         media_url, media_type, message_id, status, created_at,
         reply_to_message_id, interactive_reply_id,
         error_code, error_title, error_details
       ) VALUES ($1, $2, 'customer', $3, $4, $5, $6, $7, 'delivered', $8, $9, $10, $11, $12, $13)
       ON CONFLICT (message_id) WHERE message_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [
        conversation.id,
        whatsappConfigId,
        contentType,
        contentText,
        mediaUrl,
        mediaType,
        message.id,
        receivedAt,
        replyToInternalId,
        interactiveReplyId,
        errorCode,
        errorTitle,
        errorDetails,
      ]
    );
    insertedRows = res.rows;
  } catch (msgError) {
    console.error('Error inserting message:', msgError);
    return;
  }

  if (insertedRows.length === 0) {
    console.info(
      '[webhook] duplicate inbound message ignored (idempotent replay):',
      message.id
    );
    return;
  }

  const isFirstInboundMessage = await claimFirstInboundMessage(
    conversation,
    receivedAt
  );

  try {
    await query(
      `UPDATE public.conversations
       SET unread_count = unread_count + 1,
           last_message_text = $2,
           last_message_at = now(),
           last_inbound_at = now(),
           updated_at = now()
       WHERE id = $1`,
      [conversation.id, contentText || `[${message.type}]`]
    );
  } catch (convError) {
    console.error('Error updating conversation:', convError);
  }

  await reopenClosedConversation(conversation);

  // If this contact was a recent broadcast recipient, flag the reply
  // so the broadcast's `replied_count` advances (via the aggregate
  // trigger installed in migration 003).
  await flagBroadcastReplyIfAny(accountId, contactRecord.id);

  // ============================================================
  // Flow runner dispatch.
  //
  // If the runner consumes the message (it either advanced an active
  // run or started a new one), we suppress the `new_message_received`
  // + `keyword_match` automation triggers for this inbound. Customer
  // is navigating the bot menu, not sending a fresh trigger word
  // that should fork into automations.
  //
  // The relationship-level triggers (`new_contact_created`,
  // `first_inbound_message`) still fire even when consumed — those
  // are about WHO is messaging, not what they said.
  //
  // Awaited (not fire-and-forget) because we need the `consumed`
  // result before deciding whether to dispatch automations. The
  // runner has its own try/catch and never throws. Accounts with
  // no active flows take the runner's early-exit "no_match" path
  // basically for free (one indexed SELECT for the active run).
  // ============================================================
  const inboundText = contentText ?? message.text?.body ?? '';
  let contentConsumed = false;

  if (automationEnabled) {
    const flowResult = await dispatchInboundToFlows({
      accountId,
      userId: configOwnerUserId,
      contactId: contactRecord.id,
      conversationId: conversation.id,
      message: interactiveReplyId
        ? {
            kind: 'interactive_reply',
            reply_id: interactiveReplyId,
            reply_title: contentText ?? '',
            meta_message_id: message.id,
          }
        : {
            kind: 'text',
            text: contentText ?? message.text?.body ?? '',
            meta_message_id: message.id,
          },
      isFirstInboundMessage,
    });
    const flowConsumed = flowResult.consumed;

    // Fire any automations that react to this webhook event. All dispatches
    // run here (not earlier) so the contact, conversation, and inbound
    // message all exist before any step — including send_message — runs.
    // Fire-and-forget: a slow or failing automation must not block the
    // webhook's 200 OK response to Meta.

    // An automation parked at a "wait for reply" Send Buttons / Send List
    // step takes this message as its reply — a tap or typed text — and
    // continues from the step after the send. Like a Flow consuming the
    // message, that suppresses the content-level triggers and AI reply
    // below so the customer doesn't get a second bot answering. Runs
    // BEFORE the trigger dispatch so the message that parks a run can
    // never also resume it. Flows still win: only checked if no flow
    // consumed the message. Never throws.
    const automationConsumed = flowConsumed
      ? false
      : await resumeAwaitingReply({
          accountId,
          contactId: contactRecord.id,
          context: {
            message_text: inboundText,
            conversation_id: conversation.id,
            interactive_reply_id: interactiveReplyId ?? undefined,
          },
        });
    contentConsumed = flowConsumed || automationConsumed;

    const automationTriggers: (
      | 'new_contact_created'
      | 'first_inbound_message'
      | 'new_message_received'
      | 'keyword_match'
      | 'interactive_reply'
    )[] = [];
    // Content-level triggers are suppressed when a flow or a waiting
    // automation consumed the message — see the comment blocks above.
    if (!contentConsumed) {
      automationTriggers.push('new_message_received', 'keyword_match');
      // Interactive tap → fire the interactive_reply trigger too (only
      // meaningful when a button/list reply actually arrived). Enables
      // automation-only chained menus; when a Flow owns the menu it will
      // have consumed the reply and this is skipped.
      if (interactiveReplyId) {
        automationTriggers.push('interactive_reply');
      }
    }
    // new_contact_created fires only when the webhook just auto-created the
    // contact row. first_inbound_message fires whenever this is the contact's
    // first-ever customer-sent message — a superset that also catches
    // manually-imported contacts sending for the first time. We dispatch both
    // so users can pick whichever semantic they want; an automation that
    // listens to only one trigger runs only when that trigger matches.
    if (contactOutcome.wasCreated)
      automationTriggers.unshift('new_contact_created');
    if (isFirstInboundMessage)
      automationTriggers.unshift('first_inbound_message');
    // Awaited — not fire-and-forget. We're inside the route's `after()`
    // block, which only keeps the function alive for promises it can see, so
    // a detached dispatch can be frozen part-way through: the log row is
    // inserted, then the steps never run. That is issue #301's failure mode
    // recurring one level down, and it's what issue #409 reported as runs
    // logging zero steps. `runAutomationsForTrigger` owns its own try/catch
    // and never throws; the `.catch` is belt-and-braces so one trigger
    // type's failure can't skip the rest of the loop.
    for (const triggerType of automationTriggers) {
      await runAutomationsForTrigger({
        accountId,
        triggerType,
        contactId: contactRecord.id,
        context: {
          message_text: inboundText,
          conversation_id: conversation.id,
          // Only set on interactive taps; drives the interactive_reply
          // trigger's exact-id match.
          interactive_reply_id: interactiveReplyId ?? undefined,
        },
      }).catch((err) => console.error('[automations] dispatch failed:', err));
    }
  }

  // Controlled AI auto-reply: runs independently of `messaging_automation_enabled`
  // when AI reply_mode is 'test' or 'live' (default 'disabled'), so Test Mode
  // works safely while unrelated automations stay disabled.
  if (!contentConsumed && !interactiveReplyId && (contentType !== 'text' || inboundText.trim())) {
    await dispatchInboundToAiReply({
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      configOwnerUserId,
      inboundMessageId: message.id,
      contentType,
      whatsappConfigId: whatsappConfigId ?? undefined,
    });
  }

  // message.received webhook (public API). Awaited — not fire-and-forget
  // — because we're inside the route's `after()` block, which only keeps
  // the function alive for promises it can see; a detached promise could
  // be frozen before it delivers. `dispatchWebhookEvent` early-exits
  // when the account has no matching endpoint and never throws.
  // (conversation.created is emitted earlier, right after the thread is
  // opened.)
  await dispatchWebhookEvent(accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contactRecord.id,
    whatsapp_message_id: message.id,
    content_type: contentType,
    text: contentText,
  });
}

async function parseMessageContent(
  message: WhatsAppMessage,
  accessToken: string,
  // Tenancy + opt-out for the media mirror. Null disables mirroring
  // entirely, which is what the account-level toggle does.
  mirror: { accountId: string } | null
): Promise<{
  contentText: string | null;
  mediaUrl: string | null;
  mediaType: string | null;
  /**
   * For interactive button / list replies: the stable id of the tapped
   * option (whatever we put on the button when sending). Used by the
   * Flows engine to advance the per-contact run; persisted to
   * `messages.interactive_reply_id` so the inbox bubble can render the
   * tap with the right affordance. Null for everything else.
   */
  interactiveReplyId: string | null;
  /**
   * Meta's account of a message it could not hand over, from the
   * `errors[0]` on a `type: 'unsupported'` delivery. All three are null
   * for every type we understand. Persisted to `messages.error_code` /
   * `error_title` / `error_details` — the columns migration 042 added for
   * failed outbound statuses, which hold the same shape of data.
   */
  errorCode: number | null;
  errorTitle: string | null;
  errorDetails: string | null;
}> {
  // getMediaUrl signature is (mediaId, accessToken) — earlier code had
  // the args swapped, so every verification hit an invalid Meta URL and
  // fell through to the catch block, leaving mediaUrl as null. That's
  // why images showed up as empty bubbles in the inbox.
  //
  // Beyond verifying, this is where inbound media gets COPIED into the
  // `chat-media` bucket (issue #466). Meta deletes media ~30 days after
  // receipt, so the `/api/whatsapp/media/<id>` proxy URL we used to
  // store is a pointer with an expiry date on it — every inbound
  // attachment silently became "Photo unavailable" a month later.
  // Mirroring stores a durable public URL instead.
  //
  // The mirror is strictly best-effort. `mirrorInboundMedia` swallows
  // its own failures and returns null, and we fall back to the proxy
  // URL — a webhook that throws would have Meta retry the delivery and
  // re-run everything downstream, which is a far worse outcome than an
  // attachment that expires.
  const verifyAndBuildUrl = async (
    mediaId: string,
    fileName?: string | null
  ): Promise<string | null> => {
    try {
      const info = await getMediaUrl({ mediaId, accessToken });

      if (mirror) {
        const mirrored = await mirrorInboundMedia({
          storage: createNativeMirrorStorage(mirror.accountId),
          accountId: mirror.accountId,
          mediaId,
          downloadUrl: info.url,
          accessToken,
          mimeType: info.mimeType,
          fileSize: info.fileSize,
          fileName,
          messageTimestamp: message.timestamp,
        });
        if (mirrored) return mirrored;
      }

      return `/api/whatsapp/media/${mediaId}`;
    } catch (error) {
      console.error(
        `Failed to verify media ${mediaId} with Meta:`,
        error instanceof Error ? error.message : error
      );
      return null;
    }
  };

  // Default shape — each case overrides only the fields it cares about.
  // Keeps the new `interactiveReplyId` field DRY across every return site.
  const empty: {
    contentText: string | null;
    mediaUrl: string | null;
    mediaType: string | null;
    interactiveReplyId: string | null;
    errorCode: number | null;
    errorTitle: string | null;
    errorDetails: string | null;
  } = {
    contentText: null,
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
    // Only the `unsupported` fallback below fills these in; every other
    // type leaves them null, exactly as before.
    errorCode: null,
    errorTitle: null,
    errorDetails: null,
  };

  switch (message.type) {
    case 'text':
      return { ...empty, contentText: message.text?.body || null };

    case 'image':
      if (message.image?.id) {
        return {
          ...empty,
          contentText: message.image.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.image.id),
          mediaType: message.image.mime_type,
        };
      }
      return empty;

    case 'video':
      if (message.video?.id) {
        return {
          ...empty,
          contentText: message.video.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.video.id),
          mediaType: message.video.mime_type,
        };
      }
      return empty;

    case 'document':
      if (message.document?.id) {
        return {
          ...empty,
          contentText:
            message.document.caption || message.document.filename || null,
          // The sender's own filename becomes the mirrored object's
          // name, so saving the attachment yields `invoice.pdf` even
          // when a caption displaced the filename in content_text.
          mediaUrl: await verifyAndBuildUrl(
            message.document.id,
            message.document.filename
          ),
          mediaType: message.document.mime_type,
        };
      }
      return empty;

    case 'audio':
      if (message.audio?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.audio.id),
          mediaType: message.audio.mime_type,
        };
      }
      return empty;

    case 'sticker':
      // Stickers are images under the hood. Treat them as such so the
      // MessageBubble renders the <img>. The caller maps the DB
      // content_type to 'image' for the CHECK constraint.
      if (message.sticker?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.sticker.id),
          mediaType: message.sticker.mime_type,
        };
      }
      return empty;

    case 'location':
      if (message.location) {
        const loc = message.location;
        const locationText = [
          loc.name,
          loc.address,
          `${loc.latitude},${loc.longitude}`,
        ]
          .filter(Boolean)
          .join(' - ');
        return { ...empty, contentText: locationText };
      }
      return empty;

    case 'reaction':
      return { ...empty, contentText: message.reaction?.emoji || null };

    case 'interactive': {
      if (message.interactive?.type === 'call_permission_reply') {
        const resp = String(
          message.interactive.call_permission_reply?.response ?? ''
        ).toLowerCase();
        const granted = resp === 'accept' || resp === 'granted';
        return {
          ...empty,
          contentText: granted
            ? 'Call permission approved'
            : 'Call permission declined',
        };
      }
      // The customer tapped a reply button or a list row on a message
      // we previously sent. Meta delivers `interactive.button_reply` for
      // 3-button messages and `interactive.list_reply` for list messages.
      // Use the human-readable title as contentText so the inbox bubble
      // renders the tap legibly ("Existing customer"), and stash the
      // stable id separately so the Flows engine can route on it.
      const reply =
        message.interactive?.button_reply ?? message.interactive?.list_reply;
      if (reply?.id) {
        return {
          ...empty,
          contentText: reply.title || reply.id,
          interactiveReplyId: reply.id,
        };
      }
      return { ...empty, contentText: '[Interactive reply]' };
    }

    case 'button': {
      // Quick-reply tap on a TEMPLATE message. Meta delivers these under
      // their own `button` envelope rather than `interactive` above, so
      // without this case they fell through to `default` and landed in
      // the inbox as "[Unsupported message type: button]" with a null
      // interactiveReplyId — which also meant the Flows engine and the
      // `interactive_reply` automation trigger never saw the tap, so
      // nothing chained off a broadcast reply (issue #478).
      //
      // `payload` is the stable value (the analogue of
      // `button_reply.id`); `text` is the visible label. Prefer the
      // payload for routing and the label for display, each falling
      // back to the other since a template may carry only one.
      const payload = message.button?.payload || null;
      const label = message.button?.text || null;
      return {
        ...empty,
        contentText: label || payload,
        interactiveReplyId: payload || label,
      };
    }

    default: {
      // Meta hands over `type: 'unsupported'` when WhatsApp itself cannot
      // represent what the customer sent — a view-once photo, a poll, a
      // disappearing message, or anything from an old or unofficial build.
      // No content comes with it and there is no endpoint to fetch it
      // later, so `errors[0]` is the only account of what happened. It was
      // dropped here, leaving agents with a bare "[Unsupported message
      // type: unsupported]" and nothing to act on. Keep the reason both in
      // the visible text and in the same three columns a failed outbound
      // status uses, so it is readable and queryable (issue #535 added
      // them for exactly this kind of loss).
      const reason = message.errors?.[0];
      const detail =
        reason?.error_data?.details || reason?.message || reason?.title;
      return {
        ...empty,
        contentText: detail
          ? `[Unsupported message type: ${message.type} — ${detail}]`
          : `[Unsupported message type: ${message.type}]`,
        errorCode: reason?.code ?? null,
        errorTitle: reason?.title ?? null,
        errorDetails: reason?.error_data?.details ?? reason?.message ?? null,
      };
    }
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any;

interface ContactOutcome {
  contact: ContactRow;
  /** True when this call created the row; drives new_contact_created
   *  automation dispatch in processMessage. */
  wasCreated: boolean;
}

/**
 * Look a contact up by BSUID. Exact match on the column backing
 * migration 040's unique index — no fuzzy matching, because a BSUID is
 * an opaque identifier with exactly one correct spelling.
 */
async function findContactByWaUserId(
  accountId: string,
  waUserId: string
): Promise<ContactRow | null> {
  try {
    const { rows } = await query<ContactRow>(
      `SELECT * FROM public.contacts
       WHERE account_id = $1 AND wa_user_id = $2
       LIMIT 1`,
      [accountId, waUserId]
    );
    return rows[0] ?? null;
  } catch (error) {
    console.error(
      '[webhook] BSUID contact lookup failed:',
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

/**
 * Fields worth writing back onto a contact we just matched, given what
 * this delivery told us. Returns null when nothing changed, so the
 * common case costs no UPDATE.
 *
 * The BSUID backfill is the important one: it stamps the id onto a
 * contact we have only ever known by phone, so the NEXT message from
 * that person — which may well arrive with no phone number at all —
 * still resolves to this same row instead of forking a new one.
 * Likewise a phone backfill upgrades a BSUID-only contact the moment
 * Meta discloses the number, making them reachable by every existing
 * phone-based code path.
 */
function contactIdentityPatch(
  existing: ContactRow,
  identity: WaIdentity
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};

  // Only ever from a label Meta actually supplied. `identityDisplayName`
  // falls back to the phone number / BSUID, which is the right choice
  // for a brand-new row but would clobber an agent's hand-edited name
  // on every inbound message from a contact with no WhatsApp profile
  // name.
  const name = identity.name || identity.waUsername;
  if (name && name !== existing.name) patch.name = name;

  if (identity.waUserId && identity.waUserId !== existing.wa_user_id) {
    patch.wa_user_id = identity.waUserId;
  }
  if (
    identity.waParentUserId &&
    identity.waParentUserId !== existing.wa_parent_user_id
  ) {
    patch.wa_parent_user_id = identity.waParentUserId;
  }
  if (identity.waUsername && identity.waUsername !== existing.wa_username) {
    patch.wa_username = identity.waUsername;
  }
  // Only ever fills a blank. An existing number is left alone — the
  // send path's variant retry already owns correcting it, and Meta's
  // formatting differences are not a reason to rewrite it.
  if (identity.phone && !normalizePhone(existing.phone ?? '')) {
    patch.phone = identity.phone;
  }

  return Object.keys(patch).length > 0 ? patch : null;
}

async function findOrCreateContact(
  accountId: string,
  configOwnerUserId: string,
  identity: WaIdentity
): Promise<ContactOutcome | null> {
  // BSUID first when we have one. It's stable per (user, business
  // portfolio) and, unlike the phone number, Meta will keep sending it
  // — so it's the key that survives a customer adopting a username.
  let existingContact: ContactRow | null = identity.waUserId
    ? await findContactByWaUserId(accountId, identity.waUserId)
    : null;

  // Fall back to the phone. The same helper backs the manual contact form
  // and CSV import, so all three paths agree on what "same number"
  // means (issue #212).
  if (!existingContact && identity.phone) {
    existingContact = (await findExistingContact(
      accountId,
      identity.phone
    )) as ContactRow | null;
  }

  if (existingContact) {
    const patch = contactIdentityPatch(existingContact, identity);
    if (patch) {
      const setClauses = ['updated_at = now()'];
      const values: unknown[] = [];
      for (const [k, v] of Object.entries(patch)) {
        values.push(v);
        setClauses.push(`${k} = $${values.length}`);
      }
      values.push(existingContact.id);
      try {
        const { rows } = await query<ContactRow>(
          `UPDATE public.contacts
           SET ${setClauses.join(', ')}
           WHERE id = $${values.length}
           RETURNING *`,
          values
        );
        if (rows[0]) existingContact = rows[0];
      } catch (updateError) {
        console.error(
          '[webhook] contact identity backfill failed:',
          updateError instanceof Error ? updateError.message : updateError
        );
      }
    }
    return { contact: existingContact, wasCreated: false };
  }

  try {
    const { rows } = await query<ContactRow>(
      `INSERT INTO public.contacts (
         account_id, user_id, phone, name, wa_user_id, wa_parent_user_id, wa_username
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        accountId,
        configOwnerUserId,
        identity.phone,
        identityDisplayName(identity),
        identity.waUserId,
        identity.waParentUserId,
        identity.waUsername,
      ]
    );
    return { contact: rows[0], wasCreated: true };
  } catch (createError) {
    if (isUniqueViolation(createError)) {
      const raced = identity.waUserId
        ? await findContactByWaUserId(accountId, identity.waUserId)
        : null;
      if (raced) return { contact: raced, wasCreated: false };
      if (identity.phone) {
        const racedByPhone = (await findExistingContact(
          accountId,
          identity.phone
        )) as ContactRow | null;
        if (racedByPhone) return { contact: racedByPhone, wasCreated: false };
      }
    }
    console.error('Error creating contact:', createError);
    return null;
  }
}

async function findOrCreateConversation(
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
  whatsappConfigId: string | null = null
): Promise<{
  conversation: {
    id: string;
    status?: string | null;
    first_inbound_at?: string | null;
    [key: string]: unknown;
  };
  created: boolean;
} | null> {
  type ConvRow = {
    id: string;
    status?: string | null;
    first_inbound_at?: string | null;
    [key: string]: unknown;
  };
  let existingRows: ConvRow[];
  try {
    const res = whatsappConfigId
      ? await query<ConvRow>(
          `SELECT * FROM public.conversations
           WHERE account_id = $1 AND contact_id = $2 AND whatsapp_config_id = $3
           ORDER BY created_at ASC
           LIMIT 1`,
          [accountId, contactId, whatsappConfigId]
        )
      : await query<ConvRow>(
          `SELECT * FROM public.conversations
           WHERE account_id = $1 AND contact_id = $2
           ORDER BY created_at ASC
           LIMIT 1`,
          [accountId, contactId]
        );
    existingRows = res.rows;
  } catch (findError) {
    console.error('Error finding conversation:', findError);
    return null;
  }

  if (existingRows.length > 0) {
    return { conversation: existingRows[0], created: false };
  }

  try {
    const { rows } = await query<ConvRow>(
      `INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [accountId, configOwnerUserId, contactId, whatsappConfigId]
    );
    return { conversation: rows[0], created: true };
  } catch (createError) {
    if (isUniqueViolation(createError)) {
      const { rows: raced } = whatsappConfigId
        ? await query<ConvRow>(
            `SELECT * FROM public.conversations
             WHERE account_id = $1 AND contact_id = $2 AND whatsapp_config_id = $3
             ORDER BY created_at ASC
             LIMIT 1`,
            [accountId, contactId, whatsappConfigId]
          )
        : await query<ConvRow>(
            `SELECT * FROM public.conversations
             WHERE account_id = $1 AND contact_id = $2
             ORDER BY created_at ASC
             LIMIT 1`,
            [accountId, contactId]
          );
      if (raced.length > 0) {
        return { conversation: raced[0], created: false };
      }
    }
    console.error('Error creating conversation:', createError);
    return null;
  }
}
