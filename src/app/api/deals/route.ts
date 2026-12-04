import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('agent');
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

    const { rows } = await query(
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
        body?.contact_id ?? null,
        body?.assigned_to ?? null,
        title,
        Number(body?.value ?? 0),
        body?.currency ?? 'USD',
        body?.notes ?? null,
        body?.expected_close_date ?? null,
        body?.status ?? 'open',
        body?.closed_at ?? null,
      ]
    );

    return NextResponse.json({ deal: rows[0] }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
