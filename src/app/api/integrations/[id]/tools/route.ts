import { NextResponse } from 'next/server';
import { requirePermission, requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenantTransaction } from '@/lib/db/pool';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId } = await requirePermission('integrations.manage');
    const { id } = await params;

    const tools = await withTenantTransaction({ accountId, userId }, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM public.integration_tools
         WHERE account_id = $1 AND integration_id = $2
         ORDER BY created_at ASC`,
        [accountId, id]
      );
      return rows;
    });

    return NextResponse.json({ tools });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) {
      return NextResponse.json({ error: 'Tool name is required' }, { status: 400 });
    }

    const description =
      typeof body.description === 'string' ? body.description.trim() : '';
    const httpMethod = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(
      body.http_method
    )
      ? body.http_method
      : 'GET';
    const endpointPath =
      typeof body.endpoint_path === 'string' && body.endpoint_path.trim()
        ? body.endpoint_path.trim()
        : '/';
    const inputSchema =
      body.input_schema && typeof body.input_schema === 'object'
        ? body.input_schema
        : {};
    const requiredFields = Array.isArray(body.required_fields)
      ? (body.required_fields as unknown[]).filter(
          (r): r is string => typeof r === 'string' && r.trim().length > 0
        )
      : [];
    const responseMapping =
      body.response_mapping && typeof body.response_mapping === 'object'
        ? body.response_mapping
        : {};
    const riskLevel = [
      'read_only',
      'low_risk_write',
      'approval_required',
      'prohibited',
    ].includes(body.risk_level)
      ? body.risk_level
      : httpMethod === 'GET'
        ? 'read_only'
        : 'approval_required';

    const requiresApproval =
      riskLevel === 'approval_required' || body.requires_approval === true;
    const timeoutMs =
      typeof body.timeout_ms === 'number' &&
      body.timeout_ms >= 500 &&
      body.timeout_ms <= 30000
        ? Math.round(body.timeout_ms)
        : 10000;
    const rateLimitPerMin =
      typeof body.rate_limit_per_min === 'number' &&
      body.rate_limit_per_min >= 1 &&
      body.rate_limit_per_min <= 600
        ? Math.round(body.rate_limit_per_min)
        : 30;

    // Write operations are disabled by default until explicitly approved
    const isApproved = riskLevel === 'read_only' && body.is_approved === true;
    const isEnabled = isApproved && body.is_enabled === true;

    const tool = await withTenantTransaction({ accountId, userId }, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO public.integration_tools (
           account_id, integration_id, name, description, source_type,
           http_method, endpoint_path, input_schema, required_fields,
           response_mapping, risk_level, requires_approval,
           is_approved, is_enabled, timeout_ms, rate_limit_per_min, created_by
         ) VALUES (
           $1, $2, $3, $4, 'rest_api',
           $5, $6, $7::jsonb, $8,
           $9::jsonb, $10, $11,
           $12, $13, $14, $15, $16
         )
         RETURNING *`,
        [
          accountId,
          id,
          name,
          description,
          httpMethod,
          endpointPath,
          JSON.stringify(inputSchema),
          requiredFields,
          JSON.stringify(responseMapping),
          riskLevel,
          requiresApproval,
          isApproved,
          isEnabled,
          timeoutMs,
          rateLimitPerMin,
          userId,
        ]
      );
      return rows[0];
    });

    return NextResponse.json({ tool }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
