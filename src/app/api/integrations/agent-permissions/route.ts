import { NextResponse } from 'next/server';
import { requirePermission, requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenantTransaction } from '@/lib/db/pool';

export async function GET(request: Request) {
  try {
    const { accountId, userId } = await requirePermission('integrations.manage');
    const url = new URL(request.url);
    const agentId = url.searchParams.get('agentId');

    const permissions = await withTenantTransaction(
      { accountId, userId },
      async (client) => {
        const params: unknown[] = [accountId];
        let sql = `
          SELECT p.*, t.name AS tool_name, t.risk_level, t.is_approved,
                 t.is_enabled AS tool_enabled, i.name AS integration_name
          FROM public.ai_agent_integration_tools p
          JOIN public.integration_tools t
            ON t.id = p.tool_id AND t.account_id = p.account_id
          JOIN public.integrations i
            ON i.id = p.integration_id AND i.account_id = p.account_id
          WHERE p.account_id = $1`;
        if (agentId) {
          params.push(agentId);
          sql += ` AND p.agent_id = $2`;
        }
        sql += ` ORDER BY i.name ASC, t.name ASC`;
        const { rows } = await client.query(sql, params);
        return rows;
      }
    );

    return NextResponse.json({ permissions });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const agentId = typeof body.agent_id === 'string' ? body.agent_id.trim() : '';
    const integrationId =
      typeof body.integration_id === 'string' ? body.integration_id.trim() : '';
    const toolId = typeof body.tool_id === 'string' ? body.tool_id.trim() : '';
    const isEnabled = body.is_enabled !== false;
    const allowWrite = body.allow_write === true;

    if (!agentId || !integrationId || !toolId) {
      return NextResponse.json(
        { error: 'agent_id, integration_id, and tool_id are required' },
        { status: 400 }
      );
    }

    const record = await withTenantTransaction({ accountId, userId }, async (client) => {
      const checkRes = await client.query<{ ok: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM public.ai_agents WHERE id = $1 AND account_id = $4)
            AND EXISTS(SELECT 1 FROM public.integrations WHERE id = $2 AND account_id = $4)
            AND EXISTS(SELECT 1 FROM public.integration_tools WHERE id = $3 AND integration_id = $2 AND account_id = $4) AS ok`,
        [agentId, integrationId, toolId, accountId]
      );
      if (!checkRes.rows[0]?.ok) {
        return null;
      }
      const { rows } = await client.query(
        `INSERT INTO public.ai_agent_integration_tools (
           account_id, agent_id, integration_id, tool_id, is_enabled, allow_write
         ) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (agent_id, tool_id) DO UPDATE
           SET is_enabled = EXCLUDED.is_enabled,
               allow_write = EXCLUDED.allow_write
         RETURNING *`,
        [accountId, agentId, integrationId, toolId, isEnabled, allowWrite]
      );
      return rows[0];
    });

    if (!record) {
      return NextResponse.json(
        { error: 'Agent, integration, or tool not found in this workspace' },
        { status: 404 }
      );
    }

    return NextResponse.json({ permission: record });
  } catch (err) {
    return toErrorResponse(err);
  }
}
