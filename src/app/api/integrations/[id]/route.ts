import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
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

async function loadIntegration(
  supabase: SupabaseClient,
  accountId: string,
  id: string
) {
  const { data, error } = await supabase
    .from('integrations')
    .select('*')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;
    const integration = await loadIntegration(supabase, accountId, id);
    if (!integration)
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    // never return credentials
    const { credentials, ...safe } = integration;
    return NextResponse.json({
      integration: { ...safe, has_credentials: !!credentials },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(
      `integrations:${userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;
    const existing = await loadIntegration(supabase, accountId, id);
    if (!existing)
      return NextResponse.json({ error: 'Not found' }, { status: 404 });

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object')
      return NextResponse.json(
        { error: t('common.invalidRequestBody') },
        { status: 400 }
      );

    const updates: Record<string, unknown> = {};
    if (typeof body.name === 'string') updates.name = body.name.trim();
    if (typeof body.base_url === 'string') {
      const raw = body.base_url.trim();
      const normalized = raw ? normalizeIntegrationBaseUrl(raw) : null;
      if (raw && !normalized)
        return NextResponse.json(
          { error: INVALID_BASE_URL_MESSAGE },
          { status: 400 }
        );
      updates.base_url = normalized;
    }
    if (
      [
        'none',
        'api_key',
        'bearer',
        'basic',
        'oauth2',
        'custom_header',
      ].includes(body.auth_type)
    )
      updates.auth_type = body.auth_type;
    if (body.config && typeof body.config === 'object')
      updates.config = body.config;
    if (body.credentials && typeof body.credentials === 'object')
      updates.credentials = encrypt(JSON.stringify(body.credentials));
    // Stored credentials belong to the URL and auth type they were entered
    // for. Never carry them over to a different destination.
    else if (
      ('base_url' in updates && updates.base_url !== existing.base_url) ||
      ('auth_type' in updates && updates.auth_type !== existing.auth_type)
    )
      updates.credentials = null;
    if (
      typeof body.status === 'string' &&
      ['connected', 'disconnected', 'error', 'testing'].includes(body.status)
    )
      updates.status = body.status;
    updates.updated_at = new Date().toISOString();

    const { data, error } = await supabase
      .from('integrations')
      .update(updates)
      .eq('id', id)
      .eq('account_id', accountId)
      .select(
        'id, name, type, provider, status, base_url, auth_type, config, updated_at'
      )
      .single();

    if (error)
      return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ integration: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const { id } = await params;
    const existing = await loadIntegration(supabase, accountId, id);
    if (!existing)
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const { error } = await supabase
      .from('integrations')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId);
    if (error)
      return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ success: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
