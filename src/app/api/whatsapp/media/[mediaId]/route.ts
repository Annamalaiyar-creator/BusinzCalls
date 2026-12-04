import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';
import { mediaProxyHeaders } from '@/lib/media/proxy-response-headers';

const t = getT('Api');

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ mediaId: string }> }
) {
  try {
    const { mediaId } = await params;

    if (!mediaId) {
      return NextResponse.json(
        { error: t('media.idRequired') },
        { status: 400 }
      );
    }

    const { accountId, userId } = await getCurrentAccount();

    const limit = checkRateLimit(
      `whatsapp-media:${userId}`,
      RATE_LIMITS.whatsappMedia
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { rows } = await query<{ access_token: string }>(
      `SELECT access_token FROM public.whatsapp_config
       WHERE account_id = $1
       ORDER BY is_default DESC, created_at ASC
       LIMIT 1`,
      [accountId]
    );
    const config = rows[0];
    if (!config) {
      return NextResponse.json(
        { error: t('common.whatsappNotConfigured') },
        { status: 400 }
      );
    }

    const accessToken = decrypt(config.access_token);
    const mediaInfo = await getMediaUrl({ mediaId, accessToken });
    const { buffer, contentType } = await downloadMedia({
      downloadUrl: mediaInfo.url,
      accessToken,
    });

    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: mediaProxyHeaders(mediaId, contentType || mediaInfo.mimeType),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === 'UnauthorizedError' || error.name === 'ForbiddenError')
    ) {
      return toErrorResponse(error);
    }
    console.error('Error in WhatsApp media GET:', error);
    return NextResponse.json(
      { error: t('media.fetchFailed') },
      { status: 500 }
    );
  }
}
