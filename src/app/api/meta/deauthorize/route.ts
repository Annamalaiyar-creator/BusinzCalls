import { NextResponse } from 'next/server';
import { runServiceQuery } from '@/lib/db/tenant-query';
import {
  extractSignedRequestFromHttp,
  getMetaEmbeddedSignupConfig,
  verifyMetaSignedRequest,
} from '@/lib/whatsapp/embedded-signup';

/**
 * POST /api/meta/deauthorize
 *
 * Official Meta App Deauthorization Callback.
 * Verifies HMAC-SHA256 signed_request using META_APP_SECRET and disables
 * only the WhatsApp connections bound to that Meta user ID.
 */
export async function POST(request: Request) {
  const { appSecret } = getMetaEmbeddedSignupConfig();
  if (!appSecret) {
    return NextResponse.json(
      { error: 'META_APP_SECRET is not configured.' },
      { status: 500 }
    );
  }

  const signedRequest = await extractSignedRequestFromHttp(request);
  const payload = verifyMetaSignedRequest<{ user_id?: string }>(signedRequest, appSecret);
  if (!payload || !payload.user_id) {
    return NextResponse.json({ error: 'Invalid signed_request.' }, { status: 400 });
  }

  const { rows } = await runServiceQuery<{ disabled_count: number }>(
    'webhook',
    `SELECT public.deauthorize_meta_user_connections($1) AS disabled_count`,
    [String(payload.user_id).trim()]
  );

  const disabledCount = Number(rows[0]?.disabled_count ?? 0);
  console.info('[meta/deauthorize] processed deauthorization callback', {
    disabledCount,
  });
  return NextResponse.json({ ok: true, disabled_connections: disabledCount });
}
