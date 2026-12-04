import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  INVALID_BASE_URL_MESSAGE,
  normalizeIntegrationBaseUrl,
} from '@/lib/integrations/base-url';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function GET() {
  try {
    const { accountId } = await requireRole('agent');
    try {
      const { rows } = await query(
        `SELECT id, name, type, provider, status, base_url, auth_type, config,
                last_tested_at, last_test_result, created_at, updated_at
         FROM public.integrations
         WHERE account_id = $1
         ORDER BY created_at DESC`,
        [accountId]
      );
      return NextResponse.json({ integrations: rows });
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 }
      );
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(
      `integrations:${userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object')
      return NextResponse.json(
        { error: t('common.invalidRequestBody') },
        { status: 400 }
      );

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name)
      return NextResponse.json({ error: 'name is required' }, { status: 400 });
    const type = body.type === 'native' ? 'native' : 'custom';
    const provider =
      typeof body.provider === 'string' ? body.provider.trim() : 'custom';
    const rawBaseUrl =
      typeof body.base_url === 'string' ? body.base_url.trim() : '';
    const baseUrl = rawBaseUrl ? normalizeIntegrationBaseUrl(rawBaseUrl) : null;
    if (rawBaseUrl && !baseUrl)
      return NextResponse.json(
        { error: INVALID_BASE_URL_MESSAGE },
        { status: 400 }
      );
    const authType = [
      'none',
      'api_key',
      'bearer',
      'basic',
      'oauth2',
      'custom_header',
    ].includes(body.auth_type)
      ? body.auth_type
      : 'none';
    const credentials =
      body.credentials && typeof body.credentials === 'object'
        ? body.credentials
        : null;
    const config =
      body.config && typeof body.config === 'object' ? body.config : {};

    const encryptedCreds = credentials
      ? encrypt(JSON.stringify(credentials))
      : null;

    try {
      const { rows } = await query(
        `INSERT INTO public.integrations (
           account_id, name, type, provider, base_url, auth_type,
           credentials, encrypted_credentials, config, status, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'disconnected', $10)
         RETURNING id, name, type, provider, status, base_url, auth_type, config, created_at`,
        [
          accountId,
          name,
          type,
          provider,
          baseUrl,
          authType,
          encryptedCreds,
          encryptedCreds ?? '',
          JSON.stringify(config),
          userId,
        ]
      );
      return NextResponse.json({ integration: rows[0] }, { status: 201 });
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 }
      );
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}
