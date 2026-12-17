import { NextResponse } from 'next/server';
import {
  ForbiddenError,
  UnauthorizedError,
  toErrorResponse,
  withAccountContext,
  withRole,
} from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import {
  getSubscribedApps,
  listWabaPhoneNumbers,
  registerPhoneNumber,
  subscribeWabaToApp,
  verifyPhoneNumber,
} from '@/lib/whatsapp/meta-api';
import {
  explainMetaError,
  metaErrorPayload,
  type MetaConnectStep,
  type MetaErrorContext,
} from '@/lib/whatsapp/meta-error-explain';
import {
  appSubscriptionState,
  describeWabaPhoneMismatch,
  isNumericMetaId,
  phoneNumberBelongsToWaba,
} from '@/lib/whatsapp/waba-pairing';
import { encrypt, decrypt } from '@/lib/whatsapp/encryption';
import { getMetaGraphApiVersion } from '@/lib/whatsapp/api-version';
import { resolveVerifyTokenForSave } from '@/lib/whatsapp/verify-token';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

// Native PostgreSQL account resolution handled via getCurrentAccount() / requireRole().

/**
 * Shape every failed Meta call into `{ error, meta }` — the actionable
 * text plus the code / subcode / fbtrace_id / step a user can quote to
 * Meta support. Status is 400 when the fix is on the user's side (token,
 * ids, PIN) and 502 when Meta has to change something (issue #505).
 */
function metaFailure(
  err: unknown,
  step: MetaConnectStep,
  ctx: MetaErrorContext
) {
  const explained = explainMetaError(err, step, ctx);
  console.error(
    `[whatsapp/config] Meta ${step} failed:`,
    explained.metaMessage,
    {
      code: explained.code,
      subcode: explained.subcode,
      fbtrace_id: explained.fbtraceId,
    }
  );
  return NextResponse.json(
    { error: explained.summary, meta: metaErrorPayload(explained) },
    { status: explained.httpStatus }
  );
}

/**
 * GET /api/whatsapp/config
 *
 * Used by the "Test API Connection" button and by the page to check
 * whether the saved config is healthy. Returns 200 in all non-auth cases
 * so the UI can render an appropriate message rather than show a 500.
 *
 * Response shape:
 *   { connected: true,  phone_info: {...},
 *     waba_subscription: { checked, subscribed, app_id_match, error? } }
 *   { connected: false, reason: 'no_config',        message: '...' }
 *   { connected: false, reason: 'token_corrupted',  message: '...', needs_reset: true }
 *   { connected: false, reason: 'meta_api_error',   message: '...',
 *     meta: { code, subcode, fbtrace_id, step, field, message } }
 */
export async function GET() {
  try {
    let resolved = false;
    try {
      return await withAccountContext(async ({ accountId }) => {
        resolved = true;

    let config: {
      phone_number_id: string;
      waba_id: string | null;
      access_token: string;
      verify_token: string | null;
      status: string;
      registered_at: string | null;
      subscribed_apps_at: string | null;
      last_registration_error: string | null;
      mirror_inbound_media: boolean;
      messaging_automation_enabled: boolean;
      voice_calling_enabled: boolean;
      dry_run_mode: boolean;
    } | undefined;
    try {
      const res = await query<{
        phone_number_id: string;
        waba_id: string | null;
        access_token: string;
        verify_token: string | null;
        status: string;
        registered_at: string | null;
        subscribed_apps_at: string | null;
        last_registration_error: string | null;
        mirror_inbound_media: boolean;
        messaging_automation_enabled: boolean;
        voice_calling_enabled: boolean;
        dry_run_mode: boolean;
      }>(
        `SELECT phone_number_id, waba_id, access_token, verify_token, status,
                registered_at::text AS registered_at,
                subscribed_apps_at::text AS subscribed_apps_at,
                last_registration_error,
                mirror_inbound_media, messaging_automation_enabled,
                voice_calling_enabled, dry_run_mode
         FROM public.whatsapp_config
         WHERE account_id = $1
         ORDER BY is_default DESC, created_at ASC
         LIMIT 1`,
        [accountId]
      );
      config = res.rows[0];
    } catch (configError) {
      console.error('Error fetching whatsapp_config:', configError);
      return NextResponse.json(
        {
          connected: false,
          reason: 'db_error',
          message: t('whatsappConfig.fetchFailed'),
        },
        { status: 200 }
      );
    }

    if (!config) {
      return NextResponse.json(
        {
          connected: false,
          reason: 'no_config',
          message: t('whatsappConfig.noConfig'),
          config: null,
          graph_api_version: getMetaGraphApiVersion(),
          status_breakdown: {
            api_credentials: 'missing',
            phone_number_access: 'unknown',
            messaging_account_access: 'not_configured',
            phone_registration_status: 'unverified',
            webhook_verification: 'missing',
            webhook_event_delivery: 'pending',
            calling_readiness: 'disabled',
          },
        },
        { status: 200 }
      );
    }

    // Never expose raw or encrypted tokens to the frontend; only boolean
    // presence flags alongside non-secret configuration fields.
    const safeConfig = {
      phone_number_id: config.phone_number_id,
      waba_id: config.waba_id,
      status: config.status,
      registered_at: config.registered_at ?? null,
      subscribed_apps_at: config.subscribed_apps_at ?? null,
      last_registration_error: config.last_registration_error ?? null,
      mirror_inbound_media: config.mirror_inbound_media !== false,
      messaging_automation_enabled: config.messaging_automation_enabled === true,
      voice_calling_enabled: config.voice_calling_enabled === true,
      dry_run_mode: config.dry_run_mode === true,
      has_access_token: Boolean(config.access_token),
      has_verify_token: Boolean(config.verify_token),
    };

    // Best-effort check for recent webhook event delivery (never fatal if
    // the table doesn't exist yet in mocked tests or pre-migration DBs).
    let hasWebhookDelivery = false;
    try {
      const { rows } = await query<{ id: string }>(
        `SELECT id FROM public.whatsapp_webhook_logs
         WHERE account_id = $1 AND is_test = false
         LIMIT 1`,
        [accountId]
      );
      hasWebhookDelivery = rows.length > 0;
    } catch {
      hasWebhookDelivery = false;
    }

    const baseStatusBreakdown = {
      api_credentials: safeConfig.has_access_token ? 'valid' : 'missing',
      phone_number_access: 'unknown',
      messaging_account_access: config.waba_id ? 'unknown' : 'not_configured',
      phone_registration_status: config.registered_at
        ? 'registered_locally'
        : config.last_registration_error
          ? 'error'
          : 'unverified',
      webhook_verification: safeConfig.has_verify_token
        ? 'configured'
        : 'missing',
      webhook_event_delivery: hasWebhookDelivery ? 'active' : 'pending',
      calling_readiness: safeConfig.voice_calling_enabled
        ? 'not_configured'
        : 'disabled',
    };

    // Try to decrypt the stored token with the current ENCRYPTION_KEY.
    // If this fails, the key changed (or was never consistent across envs).
    let accessToken: string;
    try {
      accessToken = decrypt(config.access_token);
    } catch (err) {
      console.error('[whatsapp/config GET] Token decryption failed:', err);
      return NextResponse.json(
        {
          connected: false,
          reason: 'token_corrupted',
          needs_reset: true,
          message: t('whatsappConfig.tokenCorrupted'),
          config: safeConfig,
          graph_api_version: getMetaGraphApiVersion(),
          status_breakdown: {
            ...baseStatusBreakdown,
            api_credentials: 'corrupted',
          },
        },
        { status: 200 }
      );
    }

    // Validate credentials against Meta
    let phoneInfo;
    try {
      phoneInfo = await verifyPhoneNumber({
        phoneNumberId: config.phone_number_id,
        accessToken,
      });
    } catch (err) {
      const explained = explainMetaError(err, 'verify_number', {
        phoneNumberId: config.phone_number_id,
        wabaId: config.waba_id,
      });
      console.error(
        '[whatsapp/config GET] Meta API verification failed:',
        explained.metaMessage
      );
      return NextResponse.json(
        {
          connected: false,
          reason: 'meta_api_error',
          message: explained.summary,
          meta: metaErrorPayload(explained),
          config: safeConfig,
          graph_api_version: getMetaGraphApiVersion(),
          status_breakdown: {
            ...baseStatusBreakdown,
            api_credentials: 'invalid',
            phone_number_access: 'error',
          },
        },
        { status: 200 }
      );
    }

    // Credentials work. Also report whether the WABA is subscribed to
    // this app — valid credentials with an unsubscribed WABA is exactly
    // the "connected but no messages arrive" state (issue #505). Never
    // fatal: the token may lack whatsapp_business_management and still
    // be fine for sending.
    let wabaSubscription: {
      checked: boolean;
      subscribed: boolean | null;
      app_id_match: boolean | null;
      error?: string;
    } = { checked: false, subscribed: null, app_id_match: null };
    if (config.waba_id) {
      try {
        const subs = await getSubscribedApps({
          wabaId: config.waba_id,
          accessToken,
        });
        const state = appSubscriptionState(subs, process.env.META_APP_ID);
        wabaSubscription = {
          checked: true,
          subscribed: state.subscribed,
          app_id_match: state.appIdMatch,
        };
      } catch (err) {
        const explained = explainMetaError(err, 'subscribed_apps', {
          wabaId: config.waba_id,
        });
        wabaSubscription = {
          checked: true,
          subscribed: null,
          app_id_match: null,
          error: explained.summary,
        };
      }
    }

    return NextResponse.json({
      connected: true,
      config: safeConfig,
      phone_info: phoneInfo,
      waba_subscription: wabaSubscription,
      graph_api_version: getMetaGraphApiVersion(),
      status_breakdown: {
        ...baseStatusBreakdown,
        api_credentials: 'valid',
        phone_number_access: 'ok',
        messaging_account_access: !config.waba_id
          ? 'not_configured'
          : wabaSubscription.error
            ? 'error'
            : wabaSubscription.subscribed === true
              ? 'ok'
              : 'unknown',
        // Missing local registered_at cannot be treated as proof of Meta
        // registration even when verifyPhoneNumber succeeds.
        phone_registration_status: config.registered_at
          ? 'registered_locally'
          : config.last_registration_error
            ? 'error'
            : 'unverified',
      },
    });
      });
    } catch (err) {
      if (resolved) throw err;
      if (err instanceof UnauthorizedError) {
        return NextResponse.json(
          { error: t('common.unauthorized') },
          { status: 401 }
        );
      }
      return NextResponse.json(
        {
          connected: false,
          reason: 'no_account',
          message: t('common.profileNotLinked'),
        },
        { status: 200 }
      );
    }
  } catch (error) {
    console.error('Error in WhatsApp config GET:', error);
    return NextResponse.json(
      {
        connected: false,
        reason: 'unknown',
        message: t('common.internalServerError'),
      },
      { status: 500 }
    );
  }
}

/**
 * POST /api/whatsapp/config
 *
 * Saves or updates the WhatsApp config for the authenticated user.
 * Verifies credentials with Meta first, then encrypts and stores.
 *
 * Every Meta failure answers `{ error, meta: { code, subcode,
 * fbtrace_id, step, field, message } }` — `error` is the actionable
 * text, `meta` is what to quote to Meta support. 400 = fix it on the
 * form (token / ids / PIN), 502 = Meta has to change something.
 */
export async function POST(request: Request) {
  try {
    return await withRole('admin', async ({ accountId, userId }) => {
    const limit = checkRateLimit(
      `whatsapp-admin:${userId}`,
      RATE_LIMITS.whatsappAdmin
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json();
    const { phone_number_id, waba_id, access_token, verify_token, pin } = body;

    if (!phone_number_id) {
      return NextResponse.json(
        { error: t('whatsappConfig.credentialsRequired') },
        { status: 400 }
      );
    }

    // Meta ids are decimal digit strings. Catch the classic paste
    // mistakes (the +phone number, a display name, a URL) here with a
    // named field, instead of letting Meta answer "(#100) Unsupported
    // get request" for a value we could have rejected up front.
    if (!isNumericMetaId(phone_number_id)) {
      return NextResponse.json(
        {
          error: t('whatsappConfig.phoneIdDigits'),
          field: 'phone_number_id',
        },
        { status: 400 }
      );
    }
    if (
      waba_id !== undefined &&
      waba_id !== null &&
      waba_id !== '' &&
      !isNumericMetaId(waba_id)
    ) {
      return NextResponse.json(
        {
          error: t('whatsappConfig.wabaIdDigits'),
          field: 'waba_id',
        },
        { status: 400 }
      );
    }
    const metaCtx: MetaErrorContext = {
      phoneNumberId: phone_number_id,
      wabaId: waba_id || null,
    };

    if (pin !== undefined && pin !== null && pin !== '') {
      if (typeof pin !== 'string' || !/^\d{6}$/.test(pin)) {
        return NextResponse.json(
          { error: t('whatsappConfig.pinDigits') },
          { status: 400 }
        );
      }
    }

    // Reject if another account has already claimed this phone_number_id.
    // wacrm is single-tenant-per-WhatsApp-number — letting two accounts
    // bind the same number causes the webhook's `.single()` lookup to
    // throw PGRST116 ("multiple rows"), silently dropping every
    // inbound message. See issue #136. Post-multi-user we key on
    // account_id (not user_id) since teammates inside the same account
    // all share one config; the conflict is between accounts.
    let claimed: { account_id: string } | undefined;
    try {
      const res = await query<{ account_id: string }>(
        `SELECT account_id FROM public.whatsapp_config
         WHERE phone_number_id = $1 AND account_id <> $2
         LIMIT 1`,
        [phone_number_id, accountId]
      );
      claimed = res.rows[0];
    } catch (claimedError) {
      console.error('Error checking phone_number_id ownership:', claimedError);
      return NextResponse.json(
        { error: t('whatsappConfig.validateFailed') },
        { status: 500 }
      );
    }

    if (claimed) {
      return NextResponse.json(
        { error: t('whatsappConfig.numberLinkedElsewhere') },
        { status: 409 }
      );
    }

    const { rows: existingRows } = await query<{
      id: string;
      registered_at: string | null;
      phone_number_id: string;
      access_token: string;
      verify_token: string | null;
    }>(
      `SELECT id, registered_at::text AS registered_at, phone_number_id, access_token, verify_token
       FROM public.whatsapp_config
       WHERE account_id = $1
       ORDER BY is_default DESC, created_at ASC
       LIMIT 1`,
      [accountId]
    );
    const existing = existingRows[0];

    const incomingAccessToken =
      typeof access_token === 'string' ? access_token.trim() : '';

    if (!incomingAccessToken && !existing?.access_token) {
      return NextResponse.json(
        { error: t('whatsappConfig.credentialsRequired') },
        { status: 400 }
      );
    }

    let effectiveAccessToken: string;
    let encryptedAccessToken: string;
    if (incomingAccessToken) {
      effectiveAccessToken = incomingAccessToken;
      try {
        encryptedAccessToken = encrypt(incomingAccessToken);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Unknown encryption error';
        console.error('Encryption failed:', message);
        return NextResponse.json(
          { error: t('whatsappConfig.encryptFailed') },
          { status: 500 }
        );
      }
    } else {
      try {
        effectiveAccessToken = decrypt(existing!.access_token);
        encryptedAccessToken = existing!.access_token;
      } catch (err) {
        console.error('[whatsapp/config POST] Token decryption failed:', err);
        return NextResponse.json(
          { error: t('whatsappConfig.tokenCorrupted') },
          { status: 400 }
        );
      }
    }

    let encryptedVerifyToken: string | null;
    try {
      encryptedVerifyToken = resolveVerifyTokenForSave(
        verify_token,
        existing?.verify_token ?? null
      );
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unknown encryption error';
      console.error('Encryption failed:', message);
      return NextResponse.json(
        { error: t('whatsappConfig.encryptFailed') },
        { status: 500 }
      );
    }

    // Verify credentials with Meta BEFORE saving
    let phoneInfo;
    try {
      phoneInfo = await verifyPhoneNumber({
        phoneNumberId: phone_number_id,
        accessToken: effectiveAccessToken,
      });
    } catch (err) {
      return metaFailure(err, 'verify_number', metaCtx);
    }

    // The number resolves — now make sure it lives under the WABA the
    // user typed. A foreign-but-valid WABA ID used to save fine and
    // subscribe the *wrong* account, surfacing days later as a webhook
    // that never fires. Failing here names the mismatch instead.
    if (waba_id) {
      let wabaNumbers;
      try {
        wabaNumbers = await listWabaPhoneNumbers({
          wabaId: waba_id,
          accessToken: effectiveAccessToken,
        });
      } catch (err) {
        return metaFailure(err, 'waba_phone_numbers', metaCtx);
      }
      if (!phoneNumberBelongsToWaba(wabaNumbers, phone_number_id)) {
        return NextResponse.json(
          {
            error: describeWabaPhoneMismatch(
              wabaNumbers,
              phone_number_id,
              waba_id
            ),
            field: 'waba_id',
            meta: {
              code: null,
              subcode: null,
              fbtrace_id: null,
              step: 'waba_phone_numbers',
              field: 'waba_id',
              message: 'phone_number_id is not listed under waba_id',
            },
          },
          { status: 400 }
        );
      }
    }

    const sameNumber =
      existing?.phone_number_id === phone_number_id &&
      existing?.registered_at != null;

    // Step 1: register the phone number for inbound webhooks.
    //
    // Attempted on first save AND whenever the user supplies a fresh
    // PIN (e.g. they rotated the 2FA PIN in Meta Manager). Skipped
    // when the same number is already registered and no PIN was
    // supplied — re-registering an already-active number with a
    // stale PIN would actually fail and undo the active subscription.
    let registeredAt: string | null = sameNumber
      ? existing.registered_at
      : null;
    let registrationError: string | null = null;
    let registrationMeta: ReturnType<typeof metaErrorPayload> | null = null;
    // True when registration was deliberately skipped because no PIN
    // was supplied (see below). Distinct from registrationError — this
    // is not a failure, just an incomplete-but-valid save.
    let registrationSkipped = false;

    const needsRegistration =
      !sameNumber || (typeof pin === 'string' && pin.length > 0);
    if (needsRegistration) {
      if (!pin) {
        // No PIN provided. Meta TEST numbers (Developer Console) are
        // pre-registered by Meta and expose no two-step verification
        // PIN to set, so requiring one made them impossible to connect
        // (issue #242). The /register + PIN step only matters for
        // production numbers under a shared WABA (issue #136), so treat
        // it as best-effort: skip it, save the (already Meta-verified)
        // credentials as connected, and leave registered_at null. The
        // UI surfaces a separate "Not registered" banner with a path to
        // add a PIN later for users who do need inbound webhook routing.
        registrationSkipped = true;
      } else {
        try {
          await registerPhoneNumber({
            phoneNumberId: phone_number_id,
            accessToken: effectiveAccessToken,
            pin,
          });
          registeredAt = new Date().toISOString();
        } catch (err) {
          const explained = explainMetaError(err, 'register', metaCtx);
          registrationError = explained.summary;
          registrationMeta = metaErrorPayload(explained);
          console.error(
            'Phone number /register failed:',
            explained.metaMessage,
            registrationMeta
          );
          // We deliberately fall through and still save the row so the
          // user can retry without re-entering everything. The UI
          // surfaces `last_registration_error` so they see WHY it's
          // not actually live yet.
        }
      }
    }

    // Step 2: subscribe the WABA to this app. Idempotent on Meta's
    // side, so we call on every save and persist the timestamp.
    // Skipped only when there's no waba_id (legacy rows from before
    // we required it).
    //
    // A failure here used to be swallowed with a console.warn, which
    // left the user with a green "connected" banner and a webhook that
    // never fired. Without this subscription Meta delivers nothing, so
    // treat it as a failed connect and say why (issue #505). Nothing
    // has been written yet, so the user just fixes the cause and saves
    // again.
    let subscribedAppsAt: string | null = null;
    if (waba_id) {
      try {
        await subscribeWabaToApp({
          wabaId: waba_id,
          accessToken: effectiveAccessToken,
        });
        subscribedAppsAt = new Date().toISOString();
      } catch (err) {
        return metaFailure(err, 'subscribe_waba', metaCtx);
      }
    }

    // Persist everything in one shot. If /register failed we still
    // store the credentials and the error so the UI can guide the
    // user through a retry.
    const baseRow = {
      phone_number_id,
      waba_id: waba_id || null,
      access_token: encryptedAccessToken,
      verify_token: encryptedVerifyToken,
      status: registrationError ? 'disconnected' : 'connected',
      connected_at: registrationError ? null : new Date().toISOString(),
      registered_at: registrationError ? null : registeredAt,
      subscribed_apps_at: subscribedAppsAt ?? null,
      last_registration_error: registrationError,
      updated_at: new Date().toISOString(),
    };

    if (existing) {
      try {
        await query(
          `UPDATE public.whatsapp_config
           SET phone_number_id = $1, waba_id = $2, access_token = $3, verify_token = $4,
               status = $5, connected_at = $6, registered_at = $7,
               subscribed_apps_at = $8, last_registration_error = $9, updated_at = $10
           WHERE id = $11 AND account_id = $12`,
          [
            baseRow.phone_number_id,
            baseRow.waba_id,
            baseRow.access_token,
            baseRow.verify_token,
            baseRow.status,
            baseRow.connected_at,
            baseRow.registered_at,
            baseRow.subscribed_apps_at,
            baseRow.last_registration_error,
            baseRow.updated_at,
            existing.id,
            accountId,
          ]
        );
      } catch (updateError) {
        console.error('Error updating whatsapp_config:', updateError);
        return NextResponse.json(
          { error: t('whatsappConfig.updateFailed') },
          { status: 500 }
        );
      }
    } else {
      try {
        await query(
          `INSERT INTO public.whatsapp_config (
             account_id, user_id, phone_number_id, waba_id, access_token, verify_token,
             status, connected_at, registered_at, subscribed_apps_at,
             last_registration_error, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            accountId,
            userId,
            baseRow.phone_number_id,
            baseRow.waba_id,
            baseRow.access_token,
            baseRow.verify_token,
            baseRow.status,
            baseRow.connected_at,
            baseRow.registered_at,
            baseRow.subscribed_apps_at,
            baseRow.last_registration_error,
            baseRow.updated_at,
          ]
        );
      } catch (insertError) {
        console.error('Error inserting whatsapp_config:', insertError);
        return NextResponse.json(
          { error: t('whatsappConfig.saveFailed') },
          { status: 500 }
        );
      }
    }

    if (registrationError) {
      // Save succeeded but the number isn't actually live. Return
      // 200 with a structured error so the UI can show the specific
      // remediation step instead of a generic toast.
      return NextResponse.json({
        success: false,
        saved: true,
        registered: false,
        registration_error: registrationError,
        error: registrationError,
        meta: registrationMeta,
        phone_info: phoneInfo,
      });
    }

    return NextResponse.json({
      success: true,
      saved: true,
      registered: registeredAt != null,
      // Credentials are valid and saved, but inbound webhook
      // registration was skipped because no PIN was supplied (e.g. a
      // Meta test number). The UI shows the "Not registered" banner
      // rather than claiming the number is fully live.
      registration_skipped: registrationSkipped,
      phone_info: phoneInfo,
    });
    });
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error);
    }
    console.error('Error in WhatsApp config POST:', error);
    return NextResponse.json(
      { error: t('common.internalServerError') },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/whatsapp/config
 *
 * Removes the authenticated user's WhatsApp configuration row.
 * Used by the "Reset Configuration" button to recover from a corrupted
 * encrypted token (mismatched ENCRYPTION_KEY across environments).
 */
export async function DELETE() {
  try {
    return await withRole('admin', async ({ accountId }) => {
    try {
      await query(`DELETE FROM public.whatsapp_config WHERE account_id = $1`, [
        accountId,
      ]);
    } catch (deleteError) {
      console.error('Error deleting whatsapp_config:', deleteError);
      return NextResponse.json(
        { error: t('whatsappConfig.deleteFailed') },
        { status: 500 }
      );
    }

    return NextResponse.json({ success: true });
    });
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error);
    }
    console.error('Error in WhatsApp config DELETE:', error);
    return NextResponse.json(
      { error: t('common.internalServerError') },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/whatsapp/config
 *
 * Updates non-secret operational flags (messaging automation, voice
 * calling, webhook dry-run mode, inbound media mirroring) without
 * touching stored credentials or re-registering the number on Meta.
 */
export async function PATCH(request: Request) {
  try {
    return await withRole('admin', async ({ accountId, userId }) => {
    const limit = checkRateLimit(
      `whatsapp-admin:${userId}`,
      RATE_LIMITS.whatsappAdmin
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;

    const patch: Record<string, unknown> = {};
    for (const key of [
      'messaging_automation_enabled',
      'voice_calling_enabled',
      'dry_run_mode',
      'mirror_inbound_media',
    ] as const) {
      if (typeof body[key] === 'boolean') {
        patch[key] = body[key];
      }
    }

    if (Object.keys(patch).length === 0) {
      return NextResponse.json(
        { error: 'No valid boolean settings provided.' },
        { status: 400 }
      );
    }

    patch.updated_at = new Date().toISOString();

    const setClauses = ['updated_at = now()'];
    const values: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'updated_at') continue;
      values.push(v);
      setClauses.push(`${k} = $${values.length}`);
    }
    values.push(accountId);

    try {
      await query(
        `UPDATE public.whatsapp_config
         SET ${setClauses.join(', ')}
         WHERE account_id = $${values.length}`,
        values
      );
    } catch (error) {
      console.error('Error patching whatsapp_config:', error);
      return NextResponse.json(
        { error: t('whatsappConfig.updateFailed') },
        { status: 500 }
      );
    }

    return NextResponse.json({ success: true, updated: patch });
    });
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error);
    }
    console.error('Error in WhatsApp config PATCH:', error);
    return NextResponse.json(
      { error: t('common.internalServerError') },
      { status: 500 }
    );
  }
}
