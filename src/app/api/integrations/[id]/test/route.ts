import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  buildAuthHeaders,
  sanitizeCustomHeaders,
} from '@/lib/integrations/auth-headers';
import { validateIntegrationTargetUrl } from '@/lib/integrations/ssrf-fetch';
import { initializeRemoteMcp } from '@/lib/integrations/mcp-client';

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    return await withRole('admin', async ({ accountId, userId }) => {
      const limit = checkRateLimit(
        `integrations-test:${userId}`,
        RATE_LIMITS.adminAction
      );
      if (!limit.success) return rateLimitResponse(limit);

      const { id } = await params;
      const { rows: intRows } = await query<{
        id: string;
        base_url: string | null;
        auth_type: string;
        credentials: string | null;
        encrypted_credentials: string | null;
        connection_method?: string;
        custom_headers?: Record<string, unknown> | null;
        timeout_ms?: number;
      }>(
        `SELECT id, base_url, auth_type, credentials, encrypted_credentials,
                connection_method, custom_headers, timeout_ms
         FROM public.integrations
         WHERE id = $1 AND account_id = $2
         LIMIT 1`,
        [id, accountId]
      );
      const integration = intRows[0];
      if (!integration)
        return NextResponse.json({ error: 'Not found' }, { status: 404 });

      const start = Date.now();
      let result: {
        ok: boolean;
        status?: number;
        error?: string;
        capabilities?: Record<string, unknown>;
      } = { ok: false };
      try {
        if (!integration.base_url) throw new Error('base_url is required');
        const baseUrl = await validateIntegrationTargetUrl(integration.base_url, '');

        let credentials: Record<string, unknown> = {};
        const enc =
          integration.credentials || integration.encrypted_credentials || '';
        if (enc) {
          try {
            credentials = JSON.parse(decrypt(enc));
          } catch {
            throw new Error(
              'Stored credentials could not be read; re-enter them'
            );
          }
        }

        const mergedHeaders = {
          ...sanitizeCustomHeaders(integration.custom_headers),
          ...buildAuthHeaders(integration.auth_type, credentials),
        };
        const timeoutMs = integration.timeout_ms ?? 10_000;

        if (integration.connection_method === 'mcp_server') {
          const init = await initializeRemoteMcp({
            serverUrl: baseUrl,
            headers: mergedHeaders,
            timeoutMs,
          });
          result = { ok: true, status: 200, capabilities: init.capabilities };
        } else {
          const res = await fetch(`${baseUrl}/`, {
            method: 'GET',
            headers: mergedHeaders,
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
          });
          await res.body?.cancel();
          result = {
            ok: res.ok,
            status: res.status,
            error: res.ok ? undefined : `HTTP ${res.status}`,
          };
        }
      } catch (err) {
        result = {
          ok: false,
          error: err instanceof Error ? err.message : 'Connection failed',
        };
      }
      const elapsed = Date.now() - start;

      try {
        await query(
          `UPDATE public.integrations
           SET status = $1,
               last_tested_at = now(),
               last_connected_at = CASE WHEN $1 = 'connected' THEN now() ELSE last_connected_at END,
               last_test_result = $2::jsonb,
               mcp_capabilities = COALESCE($5::jsonb, mcp_capabilities),
               updated_at = now()
           WHERE id = $3 AND account_id = $4`,
          [
            result.ok ? 'connected' : 'error',
            JSON.stringify({ ok: result.ok, status: result.status, error: result.error, responseTime: elapsed }),
            id,
            accountId,
            result.capabilities ? JSON.stringify(result.capabilities) : null,
          ]
        );
      } catch (updateError) {
        console.error('[integrations/test] failed to save result:', updateError);
      }

      try {
        await query(
          `INSERT INTO public.integration_sync_logs (
             integration_id, account_id, direction, entity_type, status, error, duration_ms
           ) VALUES ($1, $2, 'outbound', 'connection_test', $3, $4, $5)`,
          [
            id,
            accountId,
            result.ok ? 'success' : 'failed',
            result.error ?? null,
            elapsed,
          ]
        );
      } catch (logError) {
        console.error('[integrations/test] failed to write log:', logError);
      }

      return NextResponse.json({ ...result, responseTime: elapsed });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
