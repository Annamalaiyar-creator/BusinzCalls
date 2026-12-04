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
import {
  assertUserCanAccessConnection,
  ConnectionAccessError,
  isAdminRole,
} from '@/lib/whatsapp/connections';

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

    const { accountId, userId, role } = await getCurrentAccount();

    const limit = checkRateLimit(
      `whatsapp-media:${userId}`,
      RATE_LIMITS.whatsappMedia
    );
    if (!limit.success) return rateLimitResponse(limit);

    // Prefer the exact WhatsApp connection that received this media message.
    const { rows: msgRows } = await query<{
      whatsapp_config_id: string | null;
      access_token: string;
    }>(
      `SELECT m.whatsapp_config_id, wc.access_token
       FROM public.messages m
       INNER JOIN public.conversations c ON c.id = m.conversation_id
       INNER JOIN public.whatsapp_config wc ON wc.id = m.whatsapp_config_id
       WHERE c.account_id = $1
         AND m.media_url LIKE '%' || $2
       ORDER BY m.created_at DESC
       LIMIT 1`,
      [accountId, `/api/whatsapp/media/${mediaId}`]
    );

    let config = msgRows[0];
    if (config?.whatsapp_config_id && !isAdminRole(role)) {
      try {
        await assertUserCanAccessConnection({
          accountId,
          userId,
          role,
          whatsappConfigId: config.whatsapp_config_id,
        });
      } catch (err) {
        if (err instanceof ConnectionAccessError) {
          return NextResponse.json({ error: err.message }, { status: err.status });
        }
        throw err;
      }
    }

    if (!config) {
      const { rows } = await query<{
        id: string;
        access_token: string;
      }>(
        `SELECT id, access_token FROM public.whatsapp_config
         WHERE account_id = $1
         ORDER BY is_default DESC, created_at ASC
         LIMIT 1`,
        [accountId]
      );
      if (rows[0]) {
        if (!isAdminRole(role)) {
          try {
            await assertUserCanAccessConnection({
              accountId,
              userId,
              role,
              whatsappConfigId: rows[0].id,
            });
          } catch (err) {
            if (err instanceof ConnectionAccessError) {
              return NextResponse.json(
                { error: err.message },
                { status: err.status }
              );
            }
            throw err;
          }
        }
        config = {
          whatsapp_config_id: rows[0].id,
          access_token: rows[0].access_token,
        };
      }
    }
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
