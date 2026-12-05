import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenantTransaction } from '@/lib/db/pool';
import { executeIntegrationTool } from '@/lib/integrations/tool-executor';

export async function GET() {
  try {
    const { accountId, userId } = await requireRole('admin');

    const [approvals, executions] = await withTenantTransaction(
      { accountId, userId },
      async (client) => {
        const aRes = await client.query(
          `SELECT a.*, t.name AS tool_name, t.risk_level, i.name AS integration_name
           FROM public.integration_tool_approvals a
           JOIN public.integration_tools t
             ON t.id = a.tool_id AND t.account_id = a.account_id
           JOIN public.integrations i
             ON i.id = a.integration_id AND i.account_id = a.account_id
           WHERE a.account_id = $1
           ORDER BY a.created_at DESC
           LIMIT 50`,
          [accountId]
        );
        const eRes = await client.query(
          `SELECT e.*, t.name AS tool_name, i.name AS integration_name
           FROM public.integration_tool_executions e
           JOIN public.integration_tools t
             ON t.id = e.tool_id AND t.account_id = e.account_id
           JOIN public.integrations i
             ON i.id = e.integration_id AND i.account_id = e.account_id
           WHERE e.account_id = $1
           ORDER BY e.created_at DESC
           LIMIT 50`,
          [accountId]
        );
        return [aRes.rows, eRes.rows];
      }
    );

    return NextResponse.json({ approvals, executions });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId, role } = await requireRole('admin');
    if (role !== 'owner' && role !== 'admin') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await request.json().catch(() => null);
    const approvalId =
      typeof body?.approval_id === 'string' ? body.approval_id.trim() : '';
    const decision =
      body?.decision === 'approve'
        ? 'approved'
        : body?.decision === 'reject'
          ? 'rejected'
          : null;

    if (!approvalId || !decision) {
      return NextResponse.json(
        { error: 'approval_id and decision (approve|reject) are required' },
        { status: 400 }
      );
    }

    const row = await withTenantTransaction({ accountId, userId }, async (client) => {
      const { rows } = await client.query<{
        id: string;
        integration_id: string;
        tool_id: string;
        agent_id: string | null;
        conversation_id: string | null;
        sanitized_input: Record<string, unknown>;
        status: string;
      }>(
        `UPDATE public.integration_tool_approvals
         SET status = $1, reviewed_by = $2, reviewed_at = now()
         WHERE id = $3 AND account_id = $4 AND status = 'pending'
         RETURNING *`,
        [decision, userId, approvalId, accountId]
      );
      return rows[0] ?? null;
    });

    if (!row) {
      return NextResponse.json(
        { error: 'Pending approval request not found' },
        { status: 404 }
      );
    }

    if (decision === 'approved') {
      const execResult = await executeIntegrationTool({
        accountId,
        integrationId: row.integration_id,
        toolId: row.tool_id,
        input: row.sanitized_input ?? {},
        agentId: row.agent_id,
        conversationId: row.conversation_id,
        userId,
        approvedRequestId: row.id,
        idempotencyKey: `approval:${row.id}`,
      });

      if (execResult.ok) {
        await withTenantTransaction({ accountId, userId }, async (client) => {
          await client.query(
            `UPDATE public.integration_tool_approvals
             SET status = 'executed'
             WHERE id = $1 AND account_id = $2`,
            [row.id, accountId]
          );
        });
      }

      return NextResponse.json({
        approval: { ...row, status: execResult.ok ? 'executed' : 'approved' },
        execution: execResult,
      });
    }

    return NextResponse.json({ approval: row });
  } catch (err) {
    return toErrorResponse(err);
  }
}
