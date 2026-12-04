import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const { id } = await context.params;
    const body = await request.json().catch(() => null);

    const check = await query(
      `SELECT id FROM public.pipelines WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [id, accountId]
    );
    if (!check.rowCount) {
      return NextResponse.json({ error: 'Pipeline not found' }, { status: 404 });
    }

    if (body?.action === 'add_stage') {
      const { rows } = await query(
        `INSERT INTO public.pipeline_stages (pipeline_id, name, color, position)
         VALUES ($1, $2, $3, $4)
         RETURNING *`,
        [id, body.name, body.color ?? '#3b82f6', Number(body.position ?? 0)]
      );
      return NextResponse.json({ stage: rows[0] }, { status: 201 });
    }

    if (body?.action === 'delete_stage' && typeof body?.stageId === 'string') {
      const countRes = await query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public.deals WHERE stage_id = $1 AND account_id = $2`,
        [body.stageId, accountId]
      );
      const dealCount = Number(countRes.rows[0]?.cnt ?? 0);
      if (dealCount > 0) {
        return NextResponse.json(
          { error: 'Stage has existing deals', dealCount },
          { status: 409 }
        );
      }
      await query(
        `DELETE FROM public.pipeline_stages WHERE id = $1 AND pipeline_id = $2`,
        [body.stageId, id]
      );
      return NextResponse.json({ success: true });
    }

    await withTenantTransaction({ accountId, userId }, async (client) => {
      if (typeof body?.name === 'string' && body.name.trim()) {
        await client.query(
          `UPDATE public.pipelines SET name = $1 WHERE id = $2 AND account_id = $3`,
          [body.name.trim(), id, accountId]
        );
      }
      if (Array.isArray(body?.stages)) {
        for (const s of body.stages as Array<{
          id: string;
          name: string;
          color: string;
          position: number;
        }>) {
          await client.query(
            `UPDATE public.pipeline_stages
             SET name = $1, color = $2, position = $3
             WHERE id = $4 AND pipeline_id = $5`,
            [s.name, s.color, s.position, s.id, id]
          );
        }
      }
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId } = await requireRole('admin');
    const { id } = await context.params;
    const res = await query(
      `DELETE FROM public.pipelines WHERE id = $1 AND account_id = $2`,
      [id, accountId]
    );
    if (!res.rowCount) {
      return NextResponse.json({ error: 'Pipeline not found' }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
