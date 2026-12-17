import { NextResponse } from 'next/server';
import { toErrorResponse, withAccountContext } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import { getPhoneNumberHealth } from '@/lib/whatsapp/meta-api';
import {
  parseMessagingLimit,
  parseQualityRating,
  type PhoneHealth,
} from '@/lib/whatsapp/phone-health';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';

const CACHE_HEADERS = { 'Cache-Control': 'private, max-age=300' };

function reply(body: PhoneHealth) {
  return NextResponse.json(body, { headers: CACHE_HEADERS });
}

const EMPTY: Omit<PhoneHealth, 'state'> = {
  displayPhoneNumber: null,
  quality: 'UNKNOWN',
  limit: null,
};

export async function GET() {
  try {
    return await withAccountContext(async ({ accountId, userId }) => {
    const limit = checkRateLimit(
      `whatsapp-health:${userId}`,
      RATE_LIMITS.whatsappHealth
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { rows: configs } = await query<{
      phone_number_id: string;
      access_token: string;
      status: string;
    }>(
      `SELECT phone_number_id, access_token, status
       FROM public.whatsapp_config
       WHERE account_id = $1
       ORDER BY is_default DESC, created_at ASC
       LIMIT 1`,
      [accountId]
    );
    const config = configs[0];

    if (!config || config.status !== 'connected' || !config.phone_number_id) {
      return reply({ state: 'disconnected', ...EMPTY });
    }

    try {
      const info = await getPhoneNumberHealth({
        phoneNumberId: config.phone_number_id,
        accessToken: decrypt(config.access_token),
      });
      return reply({
        state: 'connected',
        displayPhoneNumber: info.display_phone_number ?? null,
        quality: parseQualityRating(info.quality_rating),
        limit: parseMessagingLimit(
          info.whatsapp_business_manager_messaging_limit
        ),
      });
    } catch (err) {
      console.error(
        '[whatsapp/health] lookup failed:',
        err instanceof Error ? err.message : err
      );
      return reply({ state: 'unavailable', ...EMPTY });
    }
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
