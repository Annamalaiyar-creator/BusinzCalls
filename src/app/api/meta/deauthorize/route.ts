import { NextResponse } from 'next/server';
import {
  getMetaEmbeddedSignupConfig,
  verifyMetaSignedRequest,
} from '@/lib/whatsapp/embedded-signup';

/**
 * POST /api/meta/deauthorize
 *
 * Official Meta App Deauthorization Callback.
 * Verifies HMAC-SHA256 signed_request using META_APP_SECRET.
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

  console.info('[meta/deauthorize] verified deauthorization callback');
  return NextResponse.json({ ok: true });
}
