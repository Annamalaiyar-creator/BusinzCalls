import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId } = await getCurrentAccount();
    const { id } = await context.params;

    const [autRes, logRes] = await Promise.all([
      query('SELECT * FROM public.automations WHERE id = $1 AND account_id = $2 LIMIT 1', [
        id,
        accountId,
      ]),
      query(
        `SELECT l.*,
           CASE WHEN c.id IS NOT NULL
             THEN json_build_object('id', c.id, 'name', c.name, 'phone', c.phone)
             ELSE NULL
           END AS contact
         FROM public.automation_logs l
         LEFT JOIN public.contacts c ON c.id = l.contact_id
         WHERE l.automation_id = $1 AND l.account_id = $2
         ORDER BY l.created_at DESC
         LIMIT 100`,
        [id, accountId]
      ),
    ]);

    return NextResponse.json({
      automation: autRes.rows[0] ?? null,
      logs: logRes.rows,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
