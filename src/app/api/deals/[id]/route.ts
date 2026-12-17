import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';

const ALLOWED_FIELDS = new Set([
  'stage_id',
  'contact_id',
  'assigned_to',
  'title',
  'value',
  'currency',
  'notes',
  'expected_close_date',
  'status',
  'closed_at',
]);

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    return await withRole('agent', async ({ accountId }) => {
      const { id } = await context.params;
      const body = (await request.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;

      if (!body) {
        return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
      }

      const sets: string[] = [];
      const params: unknown[] = [];
      for (const [k, v] of Object.entries(body)) {
        if (!ALLOWED_FIELDS.has(k)) continue;
        params.push(v);
        sets.push(`${k} = $${params.length}`);
      }

      if (sets.length === 0) {
        return NextResponse.json({ error: 'No fields to update' }, { status: 400 });
      }

      params.push(id, accountId);
      const res = await query(
        `UPDATE public.deals
         SET ${sets.join(', ')}, updated_at = now()
         WHERE id = $${params.length - 1} AND account_id = $${params.length}
         RETURNING *`,
        params
      );

      if (!res.rowCount) {
        return NextResponse.json({ error: 'Deal not found' }, { status: 404 });
      }

      return NextResponse.json({ deal: res.rows[0] });
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    return await withRole('agent', async ({ accountId }) => {
      const { id } = await context.params;
      const res = await query(
        `DELETE FROM public.deals WHERE id = $1 AND account_id = $2`,
        [id, accountId]
      );
      if (!res.rowCount) {
        return NextResponse.json({ error: 'Deal not found' }, { status: 404 });
      }
      return NextResponse.json({ success: true });
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
