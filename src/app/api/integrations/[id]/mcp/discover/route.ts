import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { assertCompanyOutboundAllowed } from '@/lib/entitlements/service';
import { assertFeatureEnabled } from '@/lib/entitlements/quotas';
import { withTenantTransaction } from '@/lib/db/pool';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { decrypt } from '@/lib/whatsapp/encryption';
import { buildAuthHeaders, sanitizeCustomHeaders } from '@/lib/integrations/auth-headers';
import { discoverRemoteMcpTools } from '@/lib/integrations/mcp-client';

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId } = await requireRole('admin');
    await assertCompanyOutboundAllowed(accountId, 'mcp');
    await assertFeatureEnabled(accountId, 'mcp_integrations');
    const limit = checkRateLimit(`mcp-discover:${userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;

    const integration = await withTenantTransaction(
      { accountId, userId },
      async (client) => {
        const { rows } = await client.query<{
          id: string;
          base_url: string | null;
          auth_type: string;
          credentials: string | null;
          encrypted_credentials: string | null;
          custom_headers: Record<string, unknown> | null;
          connection_method: string;
          timeout_ms: number;
        }>(
          `SELECT id, base_url, auth_type, credentials, encrypted_credentials,
                  custom_headers, connection_method, timeout_ms
           FROM public.integrations
           WHERE id = $1 AND account_id = $2
           LIMIT 1`,
          [id, accountId]
        );
        return rows[0] ?? null;
      }
    );

    if (!integration) {
      return NextResponse.json({ error: 'Integration not found' }, { status: 404 });
    }
    if (!integration.base_url) {
      return NextResponse.json(
        { error: 'MCP server URL (base_url) is required' },
        { status: 400 }
      );
    }

    let creds: Record<string, unknown> = {};
    const enc = integration.credentials || integration.encrypted_credentials || '';
    if (enc) {
      creds = JSON.parse(decrypt(enc));
    }
    const headers = {
      ...sanitizeCustomHeaders(integration.custom_headers),
      ...buildAuthHeaders(integration.auth_type, creds),
    };

    const { init, tools } = await discoverRemoteMcpTools({
      serverUrl: integration.base_url,
      headers,
      timeoutMs: integration.timeout_ms ?? 10_000,
    });

    // Save discovered tools DISABLED and UNAPPROVED by default (must be explicitly approved by owner)
    const saved = await withTenantTransaction({ accountId, userId }, async (client) => {
      await client.query(
        `UPDATE public.integrations
         SET mcp_capabilities = $1::jsonb,
             status = 'connected',
             last_connected_at = now(),
             updated_at = now()
         WHERE id = $2 AND account_id = $3`,
        [JSON.stringify(init.capabilities), id, accountId]
      );

      const out = [];
      for (const tool of tools) {
        const reqFields = Array.isArray(tool.inputSchema?.required)
          ? (tool.inputSchema.required as unknown[]).filter(
              (r): r is string => typeof r === 'string'
            )
          : [];
        const { rows } = await client.query(
          `INSERT INTO public.integration_tools (
             account_id, integration_id, name, description, source_type,
             http_method, endpoint_path, input_schema, required_fields,
             risk_level, requires_approval, is_approved, is_enabled, created_by
           ) VALUES ($1, $2, $3, $4, 'mcp', 'POST', '/', $5::jsonb, $6, 'read_only', false, false, false, $7)
           ON CONFLICT (integration_id, name) DO UPDATE
             SET description = EXCLUDED.description,
                 input_schema = EXCLUDED.input_schema,
                 required_fields = EXCLUDED.required_fields,
                 updated_at = now()
           RETURNING *`,
          [
            accountId,
            id,
            tool.name,
            tool.description,
            JSON.stringify(tool.inputSchema),
            reqFields,
            userId,
          ]
        );
        out.push(rows[0]);
      }
      return out;
    });

    return NextResponse.json({
      protocolVersion: init.protocolVersion,
      serverInfo: init.serverInfo,
      capabilities: init.capabilities,
      discoveredCount: tools.length,
      tools: saved,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
