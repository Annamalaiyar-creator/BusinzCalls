import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { query } from '@/lib/db/pool';
import {
  getMetaEmbeddedSignupConfig,
  verifyMetaSignedRequest,
} from '@/lib/whatsapp/embedded-signup';

/**
 * POST /api/meta/data-deletion
 *
 * Official Meta App Review Data Deletion Request Callback.
 * Verifies HMAC-SHA256 signed_request using META_APP_SECRET, records the
 * deletion request with a confirmation_code, and returns { url, confirmation_code }.
 */
export async function POST(request: Request) {
  const { appSecret } = getMetaEmbeddedSignupConfig();
  if (!appSecret) {
    return NextResponse.json(
      { error: 'META_APP_SECRET is not configured.' },
      { status: 500 }
    );
  }

  let signedRequest = '';
  const contentType = request.headers.get('content-type') || '';
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const form = await request.formData().catch(() => null);
    signedRequest = String(form?.get('signed_request') ?? '');
  } else if (contentType.includes('application/json')) {
    const json = (await request.json().catch(() => null)) as { signed_request?: unknown } | null;
    signedRequest = typeof json?.signed_request === 'string' ? json.signed_request : '';
  } else {
    const text = await request.text().catch(() => '');
    const params = new URLSearchParams(text);
    signedRequest = params.get('signed_request') ?? '';
  }

  const payload = verifyMetaSignedRequest<{ user_id?: string }>(signedRequest, appSecret);
  if (!payload || !payload.user_id) {
    return NextResponse.json({ error: 'Invalid signed_request.' }, { status: 400 });
  }

  const confirmationCode = `del_${crypto.randomBytes(12).toString('hex')}`;
  await query(
    `INSERT INTO public.meta_data_deletion_requests (
       confirmation_code, meta_user_id, status, details
     ) VALUES ($1, $2, 'completed', $3::jsonb)`,
    [
      confirmationCode,
      String(payload.user_id),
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
