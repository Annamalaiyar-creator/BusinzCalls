import { NextResponse } from 'next/server';
import { withPermission, withRole, toErrorResponse } from '@/lib/auth/account';
import { assertCompanyOperationalWrite } from '@/lib/entitlements/service';
import {
  assertFeatureEnabled,
  commitResourceReservation,
  releaseResourceReservation,
  reserveResourceQuota,
} from '@/lib/entitlements/quotas';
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
import { getConnectorMeta } from '@/lib/integrations/registry';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function GET() {
  try {
    return await withPermission('integrations.manage', async ({ accountId }) => {
      try {
        const { rows } = await query(
          `SELECT i.id, i.name, i.type, i.provider, i.status, i.base_url, i.auth_type, i.config,
                  i.connection_method, i.app_type, i.is_enabled, i.timeout_ms, i.custom_headers,
                  i.mcp_transport, i.mcp_capabilities, i.last_tested_at, i.last_test_result,
                  i.last_connected_at, i.revoked_at, i.created_at, i.updated_at,
                  (SELECT count(*)::int FROM public.integration_tools t WHERE t.integration_id = i.id AND t.account_id = i.account_id) AS tool_count,
                  (SELECT count(DISTINCT p.agent_id)::int FROM public.ai_agent_integration_tools p WHERE p.integration_id = i.id AND p.account_id = i.account_id AND p.is_enabled = true) AS assigned_agent_count
           FROM public.integrations i
           WHERE i.account_id = $1
           ORDER BY i.created_at DESC`,
          [accountId]
        );
        return NextResponse.json({ integrations: rows });
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === '42703' || code === '42P01') {
          const { rows } = await query(
            `SELECT id, name, type, provider, status, base_url, auth_type, config,
                    last_tested_at, last_test_result, created_at, updated_at
             FROM public.integrations
             WHERE account_id = $1
             ORDER BY created_at DESC`,
            [accountId]
          );
          return NextResponse.json({ integrations: rows });
        }
        return NextResponse.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 }
        );
      }
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    return await withRole('admin', async ({ accountId, userId }) => {
      await assertCompanyOperationalWrite(accountId, 'crm_integrations');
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

      const connectionMethod = [
        'rest_api',
        'mcp_server',
        'webhook',
        'preset',
      ].includes(body.connection_method)
        ? body.connection_method
        : 'rest_api';
      const appType =
        typeof body.app_type === 'string' && body.app_type.trim()
          ? body.app_type.trim()
          : 'custom';
      const customHeaders = sanitizeCustomHeaders(body.custom_headers);
      const timeoutMs =
        typeof body.timeout_ms === 'number' &&
        body.timeout_ms >= 500 &&
        body.timeout_ms <= 30000
          ? Math.round(body.timeout_ms)
          : 10000;
      const mcpTransport =
        typeof body.mcp_transport === 'string' ? body.mcp_transport.trim() : null;

      const encryptedCreds = credentials
        ? encrypt(JSON.stringify(credentials))
        : null;

      await assertFeatureEnabled(
        accountId,
        connectionMethod === 'mcp_server' ? 'mcp_integrations' : 'crm_integrations'
      );
      const crmResv = await reserveResourceQuota({
        accountId,
        resourceKey: 'crm_integrations',
      });
      const mcpResv =
        connectionMethod === 'mcp_server'
          ? await reserveResourceQuota({
              accountId,
              resourceKey: 'mcp_connections',
            }).catch(async (err) => {
              await releaseResourceReservation(crmResv.reservationId);
              throw err;
            })
          : null;

      try {
        const { rows } = await query(
          `INSERT INTO public.integrations (
             account_id, name, type, provider, base_url, auth_type,
             credentials, encrypted_credentials, config, status, created_by,
             connection_method, app_type, custom_headers, timeout_ms, mcp_transport
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'disconnected', $10, $11, $12, $13::jsonb, $14, $15)
           RETURNING id, name, type, provider, status, base_url, auth_type, config,
                     connection_method, app_type, is_enabled, timeout_ms, custom_headers,
                     mcp_transport, created_at`,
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
            connectionMethod,
            appType,
            JSON.stringify(customHeaders),
            timeoutMs,
            mcpTransport,
          ]
        );
        const created = rows[0];
        await commitResourceReservation(crmResv.reservationId);
        if (mcpResv) await commitResourceReservation(mcpResv.reservationId);

        // Seed unapproved reference tool stubs for Businz CRM when selected
        const meta = getConnectorMeta(provider);
        if (meta?.referenceTools?.length) {
          for (const rt of meta.referenceTools) {
            await query(
              `INSERT INTO public.integration_tools (
                 account_id, integration_id, name, description, source_type,
                 http_method, endpoint_path, required_fields, risk_level,
                 requires_approval, is_approved, is_enabled, created_by
               ) VALUES ($1, $2, $3, $4, 'rest_api', $5, $6, $7, $8, $9, false, false, $10)
               ON CONFLICT (integration_id, name) DO NOTHING`,
              [
                accountId,
                created.id,
                rt.name,
                rt.description,
                rt.httpMethod,
                rt.endpointPath,
                rt.requiredFields,
                rt.riskLevel,
                rt.riskLevel === 'approval_required',
                userId,
              ]
            ).catch(() => {});
          }
        }

        await commitResourceReservation(crmResv.reservationId);
        if (mcpResv) await commitResourceReservation(mcpResv.reservationId);

        return NextResponse.json({ integration: created }, { status: 201 });
      } catch (error) {
        await releaseResourceReservation(crmResv.reservationId);
        if (mcpResv) await releaseResourceReservation(mcpResv.reservationId);
        console.error('[api/integrations] create error:', error);
        return NextResponse.json(
          { error: 'Failed to create integration' },
          { status: 500 }
        );
      }
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
