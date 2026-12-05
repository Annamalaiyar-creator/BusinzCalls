import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { query } from '@/lib/db/pool';
import {
  extractSignedRequestFromHttp,
  getMetaEmbeddedSignupConfig,
  verifyMetaSignedRequest,
} from '@/lib/whatsapp/embedded-signup';

/**
 * POST /api/meta/data-deletion
 *
 * Official Meta App Review Data Deletion Request Callback.
 * Verifies HMAC-SHA256 signed_request using META_APP_SECRET, records the
 * deletion request with status='pending' and a confirmation_code, and
 * returns { url, confirmation_code }.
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

  const confirmationCode = `del_${crypto.randomBytes(12).toString('hex')}`;
  await query(
    `SELECT * FROM public.record_meta_data_deletion_request($1, $2, 'pending', $3::jsonb)`,
    [
      confirmationCode,
      String(payload.user_id).trim(),
      JSON.stringify({ source: 'meta_signed_request' }),
    ]
  );

  const origin =
    process.env.NEXT_PUBLIC_SITE_URL?.trim().replace(/\/+$/, '') ||
    'https://calls.businz.com';

  return NextResponse.json({
    url: `${origin}/data-deletion?code=${encodeURIComponent(confirmationCode)}`,
    confirmation_code: confirmationCode,
  });
}
