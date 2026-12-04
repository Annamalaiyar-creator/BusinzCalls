import { NextResponse } from 'next/server';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import {
  assertUserCanAccessConnection,
  isAdminRole,
} from '@/lib/whatsapp/connections';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId, role } = await getCurrentAccount();
    const { id } = await context.params;

    const { rows } = await query<{ whatsapp_config_id?: string | null } & Record<string, unknown>>(
      `SELECT c.*,
         CASE WHEN ct.id IS NOT NULL THEN row_to_json(ct.*) ELSE NULL END AS contact,
         CASE WHEN pr.id IS NOT NULL THEN row_to_json(pr.*) ELSE NULL END AS assignee,
         COALESCE(wc.display_name, wc.display_phone_number, wc.phone_number_id) AS whatsapp_account_name,
         wc.display_phone_number AS whatsapp_display_phone
       FROM public.conversations c
       LEFT JOIN public.contacts ct ON ct.id = c.contact_id
       LEFT JOIN public.profiles pr ON pr.user_id = c.assigned_agent_id AND pr.account_id = c.account_id
       LEFT JOIN public.whatsapp_config wc ON wc.id = c.whatsapp_config_id
       WHERE c.id = $1 AND c.account_id = $2
       LIMIT 1`,
      [id, accountId]
    );

    if (!rows[0]) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }
    if (rows[0].whatsapp_config_id && !isAdminRole(role)) {
      await assertUserCanAccessConnection({
        accountId,
        userId,
        role,
        whatsappConfigId: rows[0].whatsapp_config_id,
      });
    }

    return NextResponse.json({ conversation: rows[0] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId } = await requireRole('agent');
    const { id } = await context.params;
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;

    if (!body) {
      return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
    }

    const allowed = [
      'status',
      'assigned_to',
      'assigned_agent_id',
      'ai_enabled',
      'unread_count',
    ];
    const sets: string[] = [];
    const params: unknown[] = [];

    for (const k of allowed) {
      if (k in body) {
        params.push(body[k]);
        sets.push(`${k} = $${params.length}`);
      }
    }

    if (sets.length === 0) {
      return NextResponse.json({ error: 'No fields to update' }, { status: 400 });
    }

    params.push(id, accountId);
    const res = await query(
      `UPDATE public.conversations
       SET ${sets.join(', ')}, updated_at = now()
       WHERE id = $${params.length - 1} AND account_id = $${params.length}
       RETURNING *`,
      params
    );

    if (!res.rowCount) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    return NextResponse.json({ conversation: res.rows[0] });
  } catch (error) {
    return toErrorResponse(error);
  }
}
