import { NextResponse } from 'next/server';
import { toErrorResponse, withRole } from '@/lib/auth/account';
import { assertCompanyOutboundAllowed } from '@/lib/entitlements/service';
import {
  assertFeatureEnabled,
  reconcileMeteredUsage,
  reserveMeteredUsage,
} from '@/lib/entitlements/quotas';
import { query } from '@/lib/db/pool';
import {
  assertProviderCapability,
  ensureProvidersRegistered,
  isProviderEnabledForWorkspace,
  ProviderCapabilityError,
  requireProviderAdapter,
  type MessagingConnectionContext,
  type ProviderKey,
  type UniversalConnectionMethod,
} from '@/lib/messaging';
import { decrypt } from '@/lib/whatsapp/encryption';
import { isConnectionEligibleForMessaging } from '@/lib/whatsapp/embedded-signup';
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import {
  sanitizePhoneForMeta,
  isValidE164,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

interface BroadcastResult {
  phone: string;
  status: 'sent' | 'failed';
  whatsapp_message_id?: string;
  error?: string;
}

/**
 * Two input shapes are accepted:
 *
 *   NEW (preferred — supports per-recipient variable substitution):
 *     {
 *       recipients: Array<{ phone: string; params: string[] }>,
 *       template_name, template_language
 *     }
 *
 *   LEGACY (all phones receive the same params — kept so existing
 *   callers don't break):
 *     {
 *       phone_numbers: string[],
 *       template_params: string[],
 *       template_name, template_language
 *     }
 *
 * Previous implementation only supported the legacy shape, and the
 * sending hook was forced to ship every batch with `templateParams[0]`
 * — meaning every recipient got contact-0's personalization. The new
 * shape is what actually fixes that.
 */
interface NewRecipient {
  phone: string;
  /** Body variable values, one per {{N}}. Legacy field. */
  params?: string[];
  /**
   * Structured per-send values (header text variable, media URL
   * override, URL/COPY_CODE button values). When set, takes
   * precedence over `params` for the body too — see
   * sendTemplateMessage for the merge rules.
   */
  messageParams?: SendTimeParams;
}

export async function POST(request: Request) {
  try {
    // Requires the 'agent' role — `canSendMessages` in lib/auth/roles is
    // explicit that running broadcasts is a write operation and that
    // viewers are read-only.
    //
    // This endpoint writes NOTHING to the database: it reads the config
    // and template, then calls Meta directly. So unlike the rest of the
    // app there was no RLS policy backstopping a missing role check —
    // resolving `account_id` straight off the profile (which only needs
    // 'viewer') was the ONLY gate, and it let a viewer blast a template
    // to arbitrary phone numbers from the account's WhatsApp number.
    // Nothing about that is recoverable after the fact, so the check has
    // to happen here.
    return await withRole('agent', async ({ accountId, userId }) => {
    await assertCompanyOutboundAllowed(accountId, 'broadcasts');
    await assertFeatureEnabled(accountId, 'broadcasts');

    // Per-user broadcast budget. Note: this limits how often a user
    // can *start* a campaign, not how many messages go out inside
    // one — the fan-out loop below runs without additional gating.
    const limit = checkRateLimit(`broadcast:${userId}`, RATE_LIMITS.broadcast);
    if (!limit.success) {
      return rateLimitResponse(limit);
    }

    const body = await request.json();
    const {
      recipients: newRecipients,
      phone_numbers,
      template_name,
      template_language,
      template_params,
    } = body;

    // Normalize to a list of {phone, params} regardless of shape.
    let recipients: NewRecipient[];
    if (Array.isArray(newRecipients) && newRecipients.length > 0) {
      recipients = newRecipients;
    } else if (Array.isArray(phone_numbers) && phone_numbers.length > 0) {
      const shared: string[] = Array.isArray(template_params)
        ? template_params
        : [];
      recipients = phone_numbers.map((phone: string) => ({
        phone,
        params: shared,
      }));
    } else {
      return NextResponse.json(
        {
          error: t('broadcast.recipientsRequired'),
        },
        { status: 400 }
      );
    }

    if (!template_name) {
      return NextResponse.json(
        { error: t('broadcast.templateNameRequired') },
        { status: 400 }
      );
    }

    const broadcastIdemKey =
      typeof body.idempotency_key === 'string' && body.idempotency_key.trim()
        ? `bc:${body.idempotency_key.trim()}`
        : `bc:${accountId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;

    await reserveMeteredUsage({
      accountId,
      metricKey: 'broadcast_recipients',
      amount: recipients.length,
      idempotencyKey: broadcastIdemKey,
    });

    const requestedConfigId =
      typeof body.whatsapp_config_id === 'string' && body.whatsapp_config_id.trim()
        ? body.whatsapp_config_id.trim()
        : null;

    const { rows: configs } = await query<{
      id?: string;
      phone_number_id: string;
      waba_id?: string | null;
      access_token: string;
      is_active?: boolean;
      connection_state?: string | null;
      token_expires_at?: string | null;
      provider_key?: string | null;
      connection_method?: string | null;
    }>(
      requestedConfigId
        ? `SELECT wc.id, wc.phone_number_id, wc.waba_id, wc.access_token,
                  COALESCE(wc.is_active, true) AS is_active,
                  COALESCE(wc.connection_state, 'connected') AS connection_state,
                  wc.token_expires_at::text,
                  COALESCE(to_jsonb(wc)->>'provider_key', 'meta_cloud') AS provider_key,
                  COALESCE(to_jsonb(wc)->>'connection_method', 'manual') AS connection_method
           FROM public.whatsapp_config wc
           WHERE wc.account_id = $1 AND wc.id = $2
           LIMIT 1`
        : `SELECT wc.id, wc.phone_number_id, wc.waba_id, wc.access_token,
                  COALESCE(wc.is_active, true) AS is_active,
                  COALESCE(wc.connection_state, 'connected') AS connection_state,
                  wc.token_expires_at::text,
                  COALESCE(to_jsonb(wc)->>'provider_key', 'meta_cloud') AS provider_key,
                  COALESCE(to_jsonb(wc)->>'connection_method', 'manual') AS connection_method
           FROM public.whatsapp_config wc
           WHERE wc.account_id = $1
             AND COALESCE(wc.is_active, true) = true
             AND COALESCE(wc.connection_state, 'connected') IN ('connected', 'token_expiring')
             AND (wc.token_expires_at IS NULL OR wc.token_expires_at > now())
           ORDER BY wc.is_default DESC, wc.created_at ASC
           LIMIT 1`,
      requestedConfigId ? [accountId, requestedConfigId] : [accountId]
    );
    const config = configs[0];

    if (!config) {
      return NextResponse.json(
        {
          error: t('common.whatsappNotConfiguredSetup'),
        },
        { status: 400 }
      );
    }
    const eligibility = isConnectionEligibleForMessaging(config);
    if (!eligibility.eligible) {
      return NextResponse.json(
        {
          error:
            eligibility.reason === 'token_expired'
              ? 'WhatsApp access token has expired. Please reconnect this number.'
              : eligibility.reason === 'connection_disabled'
                ? 'Selected WhatsApp connection is disabled.'
                : `Selected WhatsApp connection is not ready for messaging (state: ${eligibility.reason}).`,
        },
        { status: 403 }
      );
    }

    const providerKey = (config.provider_key ?? 'meta_cloud') as ProviderKey;
    const providerEnabled = await isProviderEnabledForWorkspace({
      accountId,
      userId,
      providerKey,
    });
    if (!providerEnabled) {
      return NextResponse.json(
        { error: `Messaging provider "${providerKey}" is currently disabled for this workspace.` },
        { status: 403 }
      );
    }
    ensureProvidersRegistered();
    const adapter = requireProviderAdapter(providerKey);
    try {
      assertProviderCapability(adapter, 'supportsBroadcasts');
      assertProviderCapability(adapter, 'supportsCloudTemplates');
    } catch (err) {
      if (err instanceof ProviderCapabilityError) {
        await reconcileMeteredUsage({
          accountId,
          idempotencyKey: broadcastIdemKey,
          status: 'released',
        }).catch(() => {});

        return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
      }
      throw err;
    }

    const accessToken = decrypt(config.access_token);
    const adapterCtx: MessagingConnectionContext = {
      accountId,
      whatsappConfigId: config.id ?? '',
      providerKey,
      connectionMethod: (config.connection_method ?? 'manual') as UniversalConnectionMethod,
      phoneNumberId: config.phone_number_id,
      wabaId: config.waba_id ?? null,
      accessToken,
      displayPhoneNumber: null,
      displayName: null,
    };

    // Load the template row once so sendTemplateMessage can build
    // header + button components on each iteration. Loading inside
    // the loop would N+1 against PostgreSQL for every recipient.
    // Guard against a malformed local row crashing every send in
    // the loop with the same opaque TypeError — fail loudly once.
    const resolvedTemplate = await resolveTemplateRow(
      accountId,
      template_name,
      template_language
    );
    if (resolvedTemplate.malformed) {
      return NextResponse.json(
        {
          error: t('broadcast.templateMalformed'),
        },
        { status: 500 }
      );
    }
    const templateRow = resolvedTemplate.row;

    const results: BroadcastResult[] = [];
    let sentCount = 0;
    let failedCount = 0;

    for (const recipient of recipients) {
      const sanitized = sanitizePhoneForMeta(recipient.phone);

      if (!isValidE164(sanitized)) {
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: t('broadcast.invalidPhoneFormat'),
        });
        failedCount++;
        continue;
      }

      // Retry with phone variants on "not in allowed list" so numbers
      // that differ only in a trunk-prefix 0 still reach recipients.
      const variants = phoneVariants(sanitized);
      let sentMessageId: string | null = null;
      let lastError: string | null = null;

      for (const variant of variants) {
        try {
          const result = await adapter.sendTemplate!(adapterCtx, {
            to: variant,
            templateName: template_name,
            language: resolvedTemplate.language,
            template: templateRow ?? undefined,
            messageParams: recipient.messageParams,
            params: recipient.params ?? [],
          });
          sentMessageId = result.externalMessageId;
          lastError = null;
          break;
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : t('common.unknownError');
          if (!isRecipientNotAllowedError(errorMessage)) {
            lastError = errorMessage;
            break;
          }
          lastError = errorMessage;
          // retry with next variant
        }
      }

      if (sentMessageId) {
        results.push({
          phone: recipient.phone,
          status: 'sent',
          whatsapp_message_id: sentMessageId,
        });
        sentCount++;
      } else {
        console.error(
          `Failed to send broadcast to ${recipient.phone}:`,
          lastError
        );
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: lastError || t('common.unknownError'),
        });
        failedCount++;
      }
    }

    await reconcileMeteredUsage({
      accountId,
      idempotencyKey: broadcastIdemKey,
      status: sentCount > 0 ? 'committed' : 'released',
      actualAmount: sentCount,
    }).catch(() => {});

    return NextResponse.json({
      success: true,
      total: recipients.length,
      sent: sentCount,
      failed: failedCount,
      results,
    });
    });
  } catch (error) {
    // requireRole throws Unauthorized/Forbidden; toErrorResponse maps
    // those to 401/403 and collapses anything else to a generic 500.
    console.error('Error in WhatsApp broadcast POST:', error);
    return toErrorResponse(error);
  }
}
