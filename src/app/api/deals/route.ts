import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenantTransaction } from '@/lib/db/pool';
import { assertCompanyOperationalWrite } from '@/lib/entitlements/service';

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('agent');
    await assertCompanyOperationalWrite(accountId);
    const body = await request.json().catch(() => null);
    const title = typeof body?.title === 'string' ? body.title.trim() : '';
    const pipelineId = typeof body?.pipeline_id === 'string' ? body.pipeline_id : '';
    const stageId = typeof body?.stage_id === 'string' ? body.stage_id : '';

    if (!title || !pipelineId || !stageId) {
      return NextResponse.json(
        { error: 'title, pipeline_id, and stage_id are required' },
        { status: 400 }
      );
    }

    const contactId = typeof body?.contact_id === 'string' && body.contact_id.trim() ? body.contact_id.trim() : null;
    const assignedTo = typeof body?.assigned_to === 'string' && body.assigned_to.trim() ? body.assigned_to.trim() : null;

    const deal = await withTenantTransaction({ accountId, userId }, async (client) => {
      const pCheck = await client.query(
        `SELECT 1 FROM public.pipelines p
         JOIN public.pipeline_stages s ON s.pipeline_id = p.id
         WHERE p.id = $1 AND p.account_id = $2 AND s.id = $3
         LIMIT 1`,
        [pipelineId, accountId, stageId]
      );
      if (pCheck.rows.length === 0) {
        return { error: 'Pipeline or stage not found in this workspace', status: 404 as const };
      }
      if (contactId) {
        const cCheck = await client.query(
          `SELECT 1 FROM public.contacts WHERE id = $1 AND account_id = $2 LIMIT 1`,
          [contactId, accountId]
        );
        if (cCheck.rows.length === 0) {
          return { error: 'Contact not found in this workspace', status: 404 as const };
        }
      }
      if (assignedTo) {
        const uCheck = await client.query(
          `SELECT 1 FROM public.profiles p
           LEFT JOIN public.account_memberships m
             ON m.user_id = p.user_id AND m.account_id = $2 AND m.is_active = true
           WHERE p.user_id = $1 AND (p.account_id = $2 OR m.id IS NOT NULL)
           LIMIT 1`,
          [assignedTo, accountId]
        );
        if (uCheck.rows.length === 0) {
          return { error: 'Assigned user is not a member of this workspace', status: 400 as const };
        }
      }

      const { rows } = await client.query(
        `INSERT INTO public.deals (
           user_id, account_id, pipeline_id, stage_id,
           contact_id, assigned_to, title, value, currency, notes,
           expected_close_date, status, closed_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING *`,
        [
          userId,
          accountId,
          pipelineId,
          stageId,
          contactId,
          assignedTo,
          title,
          Number(body?.value ?? 0),
          body?.currency ?? 'USD',
          body?.notes ?? null,
          body?.expected_close_date ?? null,
          body?.status ?? 'open',
          body?.closed_at ?? null,
        ]
      );
      return { deal: rows[0], status: 201 as const };
    });

    if ('error' in deal) {
      return NextResponse.json({ error: deal.error }, { status: deal.status });
    }

    return NextResponse.json({ deal: deal.deal }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
