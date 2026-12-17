import { NextResponse } from 'next/server';
import { withPermission, withRole, toErrorResponse } from '@/lib/auth/account';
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
import { sanitizeCustomHeaders } from '@/lib/integrations/auth-headers';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

async function loadIntegration(accountId: string, id: string) {
  const { rows } = await query<Record<string, unknown>>(
    `SELECT * FROM public.integrations WHERE id = $1 AND account_id = $2 LIMIT 1`,
    [id, accountId]
  );
  return rows[0] ?? null;
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    return await withPermission('integrations.manage', async ({ accountId }) => {
      const { id } = await params;
      const integration = await loadIntegration(accountId, id);
      if (!integration)
        return NextResponse.json({ error: 'Not found' }, { status: 404 });
      const { credentials, encrypted_credentials, ...safe } = integration;
      return NextResponse.json({
        integration: {
          ...safe,
          has_credentials: Boolean(credentials || encrypted_credentials),
        },
      });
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
    return await withRole('admin', async ({ accountId, userId }) => {
      const limit = checkRateLimit(
        `integrations:${userId}`,
        RATE_LIMITS.adminAction
      );
      if (!limit.success) return rateLimitResponse(limit);

      const { id } = await params;
      const existing = await loadIntegration(accountId, id);
      if (!existing)
        return NextResponse.json({ error: 'Not found' }, { status: 404 });

      const body = await request.json().catch(() => null);
      if (!body || typeof body !== 'object')
        return NextResponse.json(
          { error: t('common.invalidRequestBody') },
          { status: 400 }
        );

      const setClauses: string[] = ['updated_at = now()'];
      const values: unknown[] = [];

      const addUpdate = (col: string, val: unknown, cast = '') => {
        values.push(val);
        setClauses.push(`${col} = $${values.length}${cast}`);
      };

      let nextBaseUrl = existing.base_url;
      let nextAuthType = existing.auth_type;

      if (typeof body.name === 'string') addUpdate('name', body.name.trim());
      if (typeof body.is_enabled === 'boolean') {
        addUpdate('is_enabled', body.is_enabled);
        if (!body.is_enabled) addUpdate('status', 'paused');
      }
      if (body.revoke === true) {
        addUpdate('is_enabled', false);
        addUpdate('status', 'disconnected');
        addUpdate('credentials', null);
        addUpdate('encrypted_credentials', '');
        setClauses.push('revoked_at = now()');
      }
      if (typeof body.timeout_ms === 'number' && body.timeout_ms >= 500 && body.timeout_ms <= 30000) {
        addUpdate('timeout_ms', Math.round(body.timeout_ms));
      }
      if (body.custom_headers && typeof body.custom_headers === 'object') {
        addUpdate('custom_headers', JSON.stringify(sanitizeCustomHeaders(body.custom_headers)), '::jsonb');
      }
      if (typeof body.app_type === 'string') addUpdate('app_type', body.app_type.trim());
      if (typeof body.mcp_transport === 'string') addUpdate('mcp_transport', body.mcp_transport.trim());
      if (typeof body.base_url === 'string') {
        const raw = body.base_url.trim();
        const normalized = raw ? normalizeIntegrationBaseUrl(raw) : null;
        if (raw && !normalized)
          return NextResponse.json(
            { error: INVALID_BASE_URL_MESSAGE },
            { status: 400 }
          );
        nextBaseUrl = normalized;
        addUpdate('base_url', normalized);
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
      ) {
        nextAuthType = body.auth_type;
        addUpdate('auth_type', body.auth_type);
      }
      if (body.config && typeof body.config === 'object') {
        addUpdate('config', JSON.stringify(body.config), '::jsonb');
      }
      if (body.credentials && typeof body.credentials === 'object') {
        const enc = encrypt(JSON.stringify(body.credentials));
        addUpdate('credentials', enc);
        addUpdate('encrypted_credentials', enc);
      } else if (
        nextBaseUrl !== existing.base_url ||
        nextAuthType !== existing.auth_type
      ) {
        addUpdate('credentials', null);
        addUpdate('encrypted_credentials', '');
      }
      if (
        typeof body.status === 'string' &&
        ['connected', 'disconnected', 'error', 'testing', 'active', 'paused'].includes(body.status)
      ) {
        addUpdate('status', body.status);
      }

      values.push(id, accountId);
      const idIdx = values.length - 1;
      const acctIdx = values.length;

      const { rows } = await query(
        `UPDATE public.integrations
         SET ${setClauses.join(', ')}
         WHERE id = $${idIdx} AND account_id = $${acctIdx}
         RETURNING id, name, type, provider, status, base_url, auth_type, config, updated_at`,
        values
      );

      return NextResponse.json({ integration: rows[0] });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    return await withRole('admin', async ({ accountId }) => {
      const { id } = await params;
      const existing = await loadIntegration(accountId, id);
      if (!existing)
        return NextResponse.json({ error: 'Not found' }, { status: 404 });

      await query(
        `DELETE FROM public.integrations WHERE id = $1 AND account_id = $2`,
        [id, accountId]
      );
      return NextResponse.json({ success: true });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
