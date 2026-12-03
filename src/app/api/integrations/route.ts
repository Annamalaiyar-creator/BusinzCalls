import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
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
    const { supabase, accountId } = await requireRole('agent');
    const { data, error } = await supabase
      .from('integrations')
      .select(
        'id, name, type, provider, status, base_url, auth_type, config, last_tested_at, last_test_result, created_at, updated_at'
      )
      .eq('account_id', accountId)
      .order('created_at', { ascending: false });
    if (error)
      return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ integrations: data ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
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

    const { data, error } = await supabase
      .from('integrations')
      .insert({
        account_id: accountId,
        name,
        type,
        provider,
        base_url: baseUrl,
        auth_type: authType,
        credentials: encryptedCreds,
        config,
        status: 'disconnected',
      })
      .select(
        'id, name, type, provider, status, base_url, auth_type, config, created_at'
      )
      .single();

    if (error)
      return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ integration: data }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
