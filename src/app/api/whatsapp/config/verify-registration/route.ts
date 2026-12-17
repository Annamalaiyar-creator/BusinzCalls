import { NextResponse } from 'next/server';
import { toErrorResponse, withAccountContext } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import { getSubscribedApps, verifyPhoneNumber } from '@/lib/whatsapp/meta-api';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function GET() {
  try {
    return await withAccountContext(async ({ accountId, userId }) => {
    const limit = checkRateLimit(
      `whatsapp-admin:${userId}`,
      RATE_LIMITS.whatsappAdmin
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { rows } = await query<{
      phone_number_id: string;
      waba_id: string | null;
      access_token: string;
      registered_at: string | null;
      subscribed_apps_at: string | null;
      last_registration_error: string | null;
    }>(
      `SELECT phone_number_id, waba_id, access_token,
              registered_at::text AS registered_at,
              subscribed_apps_at::text AS subscribed_apps_at,
              last_registration_error
       FROM public.whatsapp_config
       WHERE account_id = $1
       ORDER BY is_default DESC, created_at ASC
       LIMIT 1`,
      [accountId]
    );
    const config = rows[0];

    if (!config) {
      return NextResponse.json({
        live: false,
        checks: { config_exists: false },
        message: t('whatsappConfig.noConfigShort'),
      });
    }

    let accessToken: string;
    try {
      accessToken = decrypt(config.access_token);
    } catch {
      return NextResponse.json({
        live: false,
        checks: {
          config_exists: true,
          token_decryptable: false,
        },
        message: t('whatsappConfig.tokenUndecryptable'),
      });
    }

    const checks: {
      config_exists: boolean;
      token_decryptable: boolean;
      phone_metadata_ok: boolean;
      waba_subscribed_to_app: boolean | null;
      locally_marked_registered: boolean;
    } = {
      config_exists: true,
      token_decryptable: true,
      phone_metadata_ok: false,
      waba_subscribed_to_app: null,
      locally_marked_registered: config.registered_at != null,
    };
    const errors: string[] = [];

    try {
      await verifyPhoneNumber({
        phoneNumberId: config.phone_number_id,
        accessToken,
      });
      checks.phone_metadata_ok = true;
    } catch (err) {
      errors.push(
        t('whatsappConfig.phoneCheckFailed', {
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }

    if (config.waba_id) {
      try {
        const subs = await getSubscribedApps({
          wabaId: config.waba_id,
          accessToken,
        });
        checks.waba_subscribed_to_app = subs.length > 0;
        if (!checks.waba_subscribed_to_app) {
          errors.push(t('whatsappConfig.wabaNoApps'));
        }
      } catch (err) {
        errors.push(
          t('whatsappConfig.wabaCheckFailed', {
            message: err instanceof Error ? err.message : String(err),
          })
        );
      }
    } else {
      errors.push(t('whatsappConfig.noWabaId'));
    }

    const live =
      checks.phone_metadata_ok &&
      (checks.waba_subscribed_to_app ?? false) &&
      checks.locally_marked_registered;

    return NextResponse.json({
      live,
      checks,
      errors,
      last_registration_error: config.last_registration_error ?? null,
      registered_at: config.registered_at ?? null,
      subscribed_apps_at: config.subscribed_apps_at ?? null,
    });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
