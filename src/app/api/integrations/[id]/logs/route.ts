import { NextResponse } from 'next/server';
import { requirePermission, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId } = await requirePermission('integrations.manage');
    const { id } = await params;

    const { rows: intRows } = await query<{ id: string }>(
      `SELECT id FROM public.integrations WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [id, accountId]
    );
    if (intRows.length === 0)
      return NextResponse.json({ error: 'Not found' }, { status: 404 });

    try {
      const { rows } = await query(
        `SELECT * FROM public.integration_sync_logs
         WHERE integration_id = $1 AND account_id = $2
         ORDER BY created_at DESC
         LIMIT 50`,
        [id, accountId]
      );
      return NextResponse.json({ logs: rows });
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 }
      );
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}
