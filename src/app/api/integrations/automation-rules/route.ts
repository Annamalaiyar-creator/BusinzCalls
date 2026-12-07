import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { withTenantTransaction } from '@/lib/db/pool';
import {
  createAutomationRule,
  listAutomationRules,
  listAutomationRuns,
} from '@/lib/integrations/automation-rules';

export async function GET() {
  try {
    const { accountId } = await requireRole('admin');
    const [rules, runs] = await Promise.all([
      listAutomationRules(accountId),
      listAutomationRuns(accountId),
    ]);
    return NextResponse.json({ rules, runs });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { accountId } = await requireRole('admin');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return NextResponse.json({ error: 'Invalid body' }, { status: 400 });

    if (body.action === 'replay_run' && typeof body.runId === 'string') {
      await withTenantTransaction({ accountId }, async (client) => {
        await client.query(
          `UPDATE public.integration_automation_runs
           SET status = 'queued', retry_count = retry_count + 1, failure_reason = NULL, updated_at = NOW()
           WHERE id = $1 AND account_id = $2`,
          [body.runId, accountId]
        );
      });
      return NextResponse.json({ replayed: true });
    }

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const triggerEvent = typeof body.triggerEvent === 'string' ? body.triggerEvent.trim() : '';
    if (!name || !triggerEvent) {
      return NextResponse.json({ error: 'name and triggerEvent are required' }, { status: 400 });
    }

    const rule = await createAutomationRule(accountId, {
      integrationId: typeof body.integrationId === 'string' && body.integrationId ? body.integrationId : null,
      name,
      triggerEvent,
      conditions: (body.conditions as Record<string, unknown>) ?? {},
      actionType: typeof body.actionType === 'string' ? body.actionType : 'prepare_template_message',
      templateName: typeof body.templateName === 'string' ? body.templateName : null,
      messageTemplate: typeof body.messageTemplate === 'string' ? body.messageTemplate : null,
      documentType: typeof body.documentType === 'string' && body.documentType ? body.documentType : null,
      requireApproval: body.requireApproval !== false,
      isEnabled: Boolean(body.isEnabled),
    });
    return NextResponse.json({ rule }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { accountId } = await requireRole('admin');
    const body = (await request.json().catch(() => null)) as { id?: string; isEnabled?: boolean } | null;
    if (!body?.id) return NextResponse.json({ error: 'id is required' }, { status: 400 });

    await withTenantTransaction({ accountId }, async (client) => {
      await client.query(
        `UPDATE public.integration_automation_rules
         SET is_enabled = $3, updated_at = NOW()
         WHERE id = $1 AND account_id = $2`,
        [body.id, accountId, Boolean(body.isEnabled)]
      );
    });
    return NextResponse.json({ updated: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
