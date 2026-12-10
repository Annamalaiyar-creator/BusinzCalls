import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { assertCompanyOperationalWrite } from '@/lib/entitlements/service';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { withTenantTransaction } from '@/lib/db/pool';
import { runServiceQuery } from '@/lib/db/tenant-query';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  listWabaPhoneNumbers,
  MetaApiError,
  registerPhoneNumber,
  verifyPhoneNumber,
} from '@/lib/whatsapp/meta-api';
import {
  exchangeMetaOAuthCode,
  getMetaEmbeddedSignupConfig,
  hashAuthorizationCode,
  inspectMetaToken,
  subscribeAppToWaba,
} from '@/lib/whatsapp/embedded-signup';
import { recordConnectionAudit } from '@/lib/whatsapp/connections';

export async function POST(request: Request) {
  let accountIdForErr: string | null = null;
  let sessionIdForErr: string | null = null;

  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }

    const { accountId, userId } = await requireRole('admin');
    accountIdForErr = accountId;
    await assertCompanyOperationalWrite(accountId);

    const body = (await request.json().catch(() => null)) as {
      sessionId?: unknown;
      code?: unknown;
      wabaId?: unknown;
      phoneNumberId?: unknown;
      businessId?: unknown;
      historySyncConsent?: unknown;
      pin?: unknown;
    } | null;

    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    const clientWabaId = typeof body?.wabaId === 'string' ? body.wabaId.trim() : null;
    const clientPhoneId =
      typeof body?.phoneNumberId === 'string' ? body.phoneNumberId.trim() : null;
    const clientBusinessId =
      typeof body?.businessId === 'string' ? body.businessId.trim() : null;
    const historySyncConsent = body?.historySyncConsent === true;
    const rawPin = typeof body?.pin === 'string' ? body.pin.trim() : '';
    if (rawPin && !/^\d{6}$/.test(rawPin)) {
      return NextResponse.json(
        { error: 'Two-step verification PIN must be a 6-digit number.' },
        { status: 400 }
      );
    }
    const pin = rawPin || null;

    if (!sessionId || !code) {
      return NextResponse.json(
        { error: 'sessionId and authorization code are required.' },
        { status: 400 }
      );
    }
    sessionIdForErr = sessionId;

    const codeHash = hashAuthorizationCode(code);

    // 1. Lock session, prevent duplicate submission & code replay.
    const sessionLock = await withTenantTransaction({ accountId, userId }, async (client) => {
      const { rows: replayRows } = await client.query<{ id: string }>(
        `SELECT id FROM public.whatsapp_onboarding_sessions WHERE auth_code_hash = $1 LIMIT 1`,
        [codeHash]
      );
      if (replayRows.length > 0) {
        return { error: 'Authorization code has already been used.', status: 409 as const };
      }

      const { rows: sRows } = await client.query<{
        id: string;
        mode: 'embedded_signup' | 'coexistence';
        status: string;
        expires_at: string;
        whatsapp_config_id: string | null;
        waba_id: string | null;
        phone_number_id: string | null;
        business_portfolio_id: string | null;
      }>(
        `SELECT id, mode, status, expires_at::text, whatsapp_config_id,
                waba_id, phone_number_id, business_portfolio_id
         FROM public.whatsapp_onboarding_sessions
         WHERE id = $1 AND account_id = $2 AND user_id = $3
         FOR UPDATE`,
        [sessionId, accountId, userId]
      );

      const s = sRows[0];
      if (!s) {
        return { error: 'Onboarding session not found.', status: 404 as const };
      }
      if (['completed', 'cancelled', 'failed', 'exchanging', 'partial'].includes(s.status)) {
        return {
          error: `Onboarding session is already ${s.status}. Please start a new onboarding session.`,
          status: 409 as const,
        };
      }
      if (new Date(s.expires_at).getTime() <= Date.now()) {
        return { error: 'Onboarding session expired. Please restart.', status: 410 as const };
      }

      let existingReconnect: {
        id: string;
        phone_number_id: string;
        waba_id: string | null;
      } | null = null;
      if (s.whatsapp_config_id) {
        const { rows: recRows } = await client.query<{
          id: string;
          phone_number_id: string;
          waba_id: string | null;
        }>(
          `SELECT id, phone_number_id, waba_id
           FROM public.whatsapp_config
           WHERE id = $1 AND account_id = $2
           LIMIT 1`,
          [s.whatsapp_config_id, accountId]
        );
        if (recRows.length === 0) {
          return { error: 'Selected WhatsApp connection for reconnect was not found.', status: 404 as const };
        }
        existingReconnect = recRows[0];
      }

      await client.query(
        `UPDATE public.whatsapp_onboarding_sessions
         SET status = 'exchanging',
             auth_code_hash = $4,
             last_step = 'exchanging_code',
             updated_at = now()
         WHERE id = $1 AND account_id = $2 AND user_id = $3`,
        [sessionId, accountId, userId, codeHash]
      );

      return { status: 200 as const, session: s, existingReconnect };
    });

    if (sessionLock.status !== 200) {
      return NextResponse.json(
        { error: sessionLock.error },
        { status: sessionLock.status }
      );
    }

    const session = sessionLock.session;
    const existingReconnect = sessionLock.existingReconnect;
    const isCoexistence = session.mode === 'coexistence';

    // 2. Server-side OAuth code exchange
    const tokenRes = await exchangeMetaOAuthCode({ code });

    // 3. Verify token validity, app ownership, required scopes & authorized WABAs via debug_token (fail-closed)
    const tokenDebug = await inspectMetaToken({ accessToken: tokenRes.accessToken });

    if (clientWabaId && session.waba_id && clientWabaId !== session.waba_id) {
      throw new MetaApiError(
        'Submitted WABA ID does not match the onboarding session.',
        { httpStatus: 409 }
      );
    }

    const resolvedWabaId =
      clientWabaId ||
      session.waba_id ||
      (tokenDebug.wabaIds.length === 1 ? tokenDebug.wabaIds[0] : null);
    if (!resolvedWabaId) {
      throw new MetaApiError(
        tokenDebug.wabaIds.length > 1
          ? 'Multiple WhatsApp Business Accounts were authorized. Please select the exact WABA to connect.'
          : 'No authorized WhatsApp Business Account (WABA) was returned by Meta.',
        { httpStatus: 400 }
      );
    }
    if (!tokenDebug.wabaIds.includes(resolvedWabaId)) {
      throw new MetaApiError(
        'The supplied WABA ID is not authorized by the Meta token.',
        { httpStatus: 403 }
      );
    }

    if (existingReconnect?.waba_id && existingReconnect.waba_id !== resolvedWabaId) {
      return NextResponse.json(
        { error: 'Reconnected WABA ID does not match the selected WhatsApp connection.' },
        { status: 409 }
      );
    }

    // 4. Discover & verify Phone Number ID belongs to authorized WABA
    const wabaNumbers = await listWabaPhoneNumbers({
      wabaId: resolvedWabaId,
      accessToken: tokenRes.accessToken,
    });
    if (wabaNumbers.length === 0) {
      throw new MetaApiError(
        'No WhatsApp phone numbers found under the authorized WABA.',
        { httpStatus: 400 }
      );
    }

    if (clientPhoneId && session.phone_number_id && clientPhoneId !== session.phone_number_id) {
      throw new MetaApiError(
        'Submitted Phone Number ID does not match the onboarding session.',
        { httpStatus: 409 }
      );
    }

    const requestedPhoneId =
      clientPhoneId ||
      session.phone_number_id ||
      existingReconnect?.phone_number_id ||
      null;
    let matchedPhone = requestedPhoneId
      ? wabaNumbers.find((n) => n.id === requestedPhoneId)
      : undefined;

    if (!requestedPhoneId) {
      if (wabaNumbers.length === 1) {
        matchedPhone = wabaNumbers[0];
      } else {
        throw new MetaApiError(
          'Multiple WhatsApp phone numbers found under this WABA. Please explicitly select the phone number to connect.',
          { httpStatus: 400 }
        );
      }
    }

    if (!matchedPhone) {
      throw new MetaApiError(
        'The supplied Phone Number ID does not belong to the authorized WABA.',
        { httpStatus: 400 }
      );
    }

    const resolvedPhoneId = matchedPhone.id;

    // 5. Duplicate, ownership, and reconnect checks BEFORE any external side effects
    if (existingReconnect && existingReconnect.phone_number_id !== resolvedPhoneId) {
      return NextResponse.json(
        { error: 'Reconnected phone number does not match the selected connection.' },
        { status: 409 }
      );
    }

    const { rows: dupRows } = await runServiceQuery<{ id: string; account_id: string }>(
      'webhook',
      `SELECT id, account_id FROM public.check_whatsapp_phone_owner($1)`,
      [resolvedPhoneId]
    );
    const existingGlobal = dupRows[0];
    if (existingGlobal && existingGlobal.account_id !== accountId) {
      return NextResponse.json(
        { error: 'This WhatsApp number is already connected to another workspace.' },
        { status: 409 }
      );
    }
    if (!session.whatsapp_config_id && existingGlobal) {
      return NextResponse.json(
        {
          error:
            'This WhatsApp number already exists in your workspace. Use Reconnect on that connection instead of adding a new one.',
        },
        { status: 409 }
      );
    }

    // 6. Verify phone number health via Meta Graph API
    const phoneMeta = await verifyPhoneNumber({
      phoneNumberId: resolvedPhoneId,
      accessToken: tokenRes.accessToken,
    });

    // 7. Subscribe WABA to BusinzCalls webhook + Cloud API registration when applicable
    let webhookHealth = 'unsubscribed';
    let registrationStatus = isCoexistence ? 'coexistence_app' : 'pending';
    let registeredNow = false;
    let lastHealthError: string | null = null;
    try {
      await subscribeAppToWaba({
        wabaId: resolvedWabaId,
        accessToken: tokenRes.accessToken,
      });
      webhookHealth = 'healthy';
    } catch (subErr) {
      lastHealthError = subErr instanceof Error ? subErr.message : String(subErr);
    }

    if (!isCoexistence && !lastHealthError) {
      if (pin) {
        try {
          await registerPhoneNumber({
            phoneNumberId: resolvedPhoneId,
            accessToken: tokenRes.accessToken,
            pin,
          });
          registrationStatus = 'registered';
          registeredNow = true;
        } catch (regErr) {
          lastHealthError = regErr instanceof Error ? regErr.message : String(regErr);
          registrationStatus = 'failed';
        }
      } else {
        lastHealthError =
          'Cloud API number registration requires a 6-digit two-step verification PIN before messaging can be enabled.';
        registrationStatus = 'pending';
      }
    }

    const { appId } = getMetaEmbeddedSignupConfig();
    const encryptedToken = encrypt(tokenRes.accessToken);
    const tokenExpiresAt = tokenDebug.expiresAtIso || tokenRes.expiresAtIso;
    const isHealthy = !lastHealthError;
    const connectionState = isHealthy ? 'connected' : 'action_required';
    const dbStatus = isHealthy ? 'connected' : 'disconnected';
    const isActive = isHealthy;
    const displayName = phoneMeta.verified_name?.trim() || matchedPhone.verified_name?.trim() || null;
    const displayPhone =
      phoneMeta.display_phone_number?.trim() ||
      matchedPhone.display_phone_number?.trim() ||
      null;
    const qualityRating = phoneMeta.quality_rating || 'UNKNOWN';
    const businessPortfolioId = clientBusinessId || session.business_portfolio_id || null;

    const savedId = await withTenantTransaction({ accountId, userId }, async (client) => {
      const wabaUpsert = await client.query<{ id: string }>(
        `INSERT INTO public.whatsapp_wabas (
           account_id, waba_id, name, business_portfolio_id, meta_app_id, encrypted_access_token
         ) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (account_id, waba_id) DO UPDATE
           SET name = COALESCE(EXCLUDED.name, public.whatsapp_wabas.name),
               business_portfolio_id = COALESCE(EXCLUDED.business_portfolio_id, public.whatsapp_wabas.business_portfolio_id),
               encrypted_access_token = EXCLUDED.encrypted_access_token,
               updated_at = now()
         RETURNING id`,
        [
          accountId,
          resolvedWabaId,
          displayName || resolvedWabaId,
          businessPortfolioId,
          appId,
          encryptedToken,
        ]
      );
      const wabaRefId = wabaUpsert.rows[0].id;

      const targetId = session.whatsapp_config_id || null;
      let configId: string;

      if (targetId) {
        await client.query(
          `UPDATE public.whatsapp_config
           SET waba_ref_id = $3,
               waba_id = $4,
               access_token = $5,
               display_name = COALESCE($6, display_name),
               display_phone_number = COALESCE($7, display_phone_number),
               business_portfolio_id = COALESCE($8, business_portfolio_id),
               meta_app_id = $9,
               quality_rating = $10,
               webhook_health = $11,
               status = $12,
               is_active = $13,
               connection_method = $14,
               connection_state = $15,
               is_coexistence = $16,
               token_expires_at = $17,
               token_type = $18,
               last_health_check_at = now(),
               last_health_error = $19,
               history_sync_consent = $20,
               registration_status = $21,
               registered_at = CASE WHEN $22 THEN now() ELSE registered_at END,
               meta_user_id = COALESCE($23, meta_user_id),
               subscribed_apps_at = CASE WHEN $11 = 'healthy' THEN now() ELSE subscribed_apps_at END,
               connected_at = CASE WHEN $13 THEN COALESCE(connected_at, now()) ELSE connected_at END,
               updated_at = now()
           WHERE id = $1 AND account_id = $2`,
          [
            targetId,
            accountId,
            wabaRefId,
            resolvedWabaId,
            encryptedToken,
            displayName,
            displayPhone,
            businessPortfolioId,
            appId,
            qualityRating,
            webhookHealth,
            dbStatus,
            isActive,
            session.mode,
            connectionState,
            isCoexistence,
            tokenExpiresAt,
            tokenRes.tokenType,
            lastHealthError,
            historySyncConsent,
            registrationStatus,
            registeredNow,
            tokenDebug.metaUserId,
          ]
        );
        configId = targetId;
      } else {
        const { rows: cntRows } = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM public.whatsapp_config WHERE account_id = $1`,
          [accountId]
        );
        const isFirst = Number(cntRows[0]?.cnt ?? 0) === 0;

        const ins = await client.query<{ id: string }>(
          `INSERT INTO public.whatsapp_config (
             account_id, user_id, waba_ref_id, phone_number_id, waba_id,
             access_token, display_name, display_phone_number,
             business_portfolio_id, meta_app_id, quality_rating, webhook_health,
             status, is_default, is_active, connected_at,
             connection_method, connection_state, is_coexistence,
             token_expires_at, token_type, last_health_check_at, last_health_error,
             history_sync_consent, registration_status, registered_at, meta_user_id, subscribed_apps_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8,
             $9, $10, $11, $12,
             $13, $14, $15, CASE WHEN $15 THEN now() ELSE NULL END,
             $16, $17, $18,
             $19, $20, now(), $21,
             $22, $23, CASE WHEN $24 THEN now() ELSE NULL END, $25,
             CASE WHEN $12 = 'healthy' THEN now() ELSE NULL END
           )
           RETURNING id`,
          [
            accountId,
            userId,
            wabaRefId,
            resolvedPhoneId,
            resolvedWabaId,
            encryptedToken,
            displayName,
            displayPhone,
            businessPortfolioId,
            appId,
            qualityRating,
            webhookHealth,
            dbStatus,
            isFirst,
            isActive,
            session.mode,
            connectionState,
            isCoexistence,
            tokenExpiresAt,
            tokenRes.tokenType,
            lastHealthError,
            historySyncConsent,
            registrationStatus,
            registeredNow,
            tokenDebug.metaUserId,
          ]
        );
        configId = ins.rows[0].id;
      }

      await client.query(
        `UPDATE public.whatsapp_onboarding_sessions
         SET status = $3,
             waba_id = $4,
             phone_number_id = $5,
             business_portfolio_id = $6,
             whatsapp_config_id = $7,
             error_message = $8,
             last_step = 'completed',
             updated_at = now()
         WHERE id = $1 AND account_id = $2`,
        [
          sessionId,
          accountId,
          lastHealthError ? 'partial' : 'completed',
          resolvedWabaId,
          resolvedPhoneId,
          businessPortfolioId,
          configId,
          lastHealthError,
        ]
      );

      await recordConnectionAudit({
        accountId,
        whatsappConfigId: configId,
        actorUserId: userId,
        action: targetId ? 'connection_reconnected' : 'connection_onboarded',
        details: {
          mode: session.mode,
          is_coexistence: isCoexistence,
          phone_number_id: resolvedPhoneId,
          waba_id: resolvedWabaId,
          webhook_health: webhookHealth,
        },
        client,
      });

      return configId;
    });

    return NextResponse.json(
      {
        ok: true,
        id: savedId,
        connection_method: session.mode,
        connection_state: connectionState,
        is_coexistence: isCoexistence,
        display_name: displayName,
        display_phone_number: displayPhone,
        phone_number_id: resolvedPhoneId,
        waba_id: resolvedWabaId,
        token_expires_at: tokenExpiresAt,
        webhook_health: webhookHealth,
        warning: lastHealthError,
      },
      { status: 201 }
    );
  } catch (err) {
    if (accountIdForErr && sessionIdForErr) {
      const msg = err instanceof Error ? err.message : String(err);
      await withTenantTransaction({ accountId: accountIdForErr }, (client) =>
        client.query(
          `UPDATE public.whatsapp_onboarding_sessions
           SET status = 'failed', error_message = $3, updated_at = now()
           WHERE id = $1 AND account_id = $2 AND status = 'exchanging'`,
          [sessionIdForErr, accountIdForErr, msg.slice(0, 500)]
        )
      ).catch(() => {});
    }
    if (err instanceof MetaApiError) {
      return NextResponse.json(
        { error: err.message, code: err.code, fbtrace_id: err.fbtraceId },
        { status: err.httpStatus >= 400 && err.httpStatus < 500 ? err.httpStatus : 400 }
      );
    }
    return toErrorResponse(err);
  }
}
