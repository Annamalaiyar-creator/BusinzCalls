import { NextResponse } from 'next/server';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { assertCompanyOperationalWrite } from '@/lib/entitlements/service';
import { withTenantTransaction } from '@/lib/db/pool';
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

    const conversation = await withTenantTransaction({ accountId, userId }, async (client) => {
      const { rows } = await client.query<{ whatsapp_config_id?: string | null } & Record<string, unknown>>(
        `SELECT c.*,
           CASE WHEN ct.id IS NOT NULL THEN row_to_json(ct.*) ELSE NULL END AS contact,
           CASE WHEN pr.id IS NOT NULL THEN row_to_json(pr.*) ELSE NULL END AS assignee,
           wc.display_name AS whatsapp_account_name,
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
        return null;
      }
      if (rows[0].whatsapp_config_id && !isAdminRole(role)) {
        await assertUserCanAccessConnection({
          accountId,
          userId,
          role,
          whatsappConfigId: rows[0].whatsapp_config_id,
          client,
        });
      }
      return rows[0];
    });

    if (!conversation) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    return NextResponse.json({ conversation });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId, role } = await requireRole('agent');
    await assertCompanyOperationalWrite(accountId);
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

    const updated = await withTenantTransaction({ accountId, userId }, async (client) => {
      for (const assignKey of ['assigned_to', 'assigned_agent_id'] as const) {
        const val = body[assignKey];
        if (typeof val === 'string' && val.trim()) {
          const memberCheck = await client.query(
            `SELECT 1 FROM public.profiles p
             LEFT JOIN public.account_memberships m
               ON m.user_id = p.user_id AND m.account_id = $2 AND m.is_active = true
             WHERE p.user_id = $1 AND (p.account_id = $2 OR m.id IS NOT NULL)
             LIMIT 1`,
            [val.trim(), accountId]
          );
          if (memberCheck.rows.length === 0) {
            return 'INVALID_ASSIGNEE' as const;
          }
        }
      }
      const convRes = await client.query<{ id: string; whatsapp_config_id: string | null }>(
        `SELECT id, whatsapp_config_id FROM public.conversations WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [id, accountId]
      );
      if (!convRes.rows[0]) {
        return null;
      }
      if (convRes.rows[0].whatsapp_config_id && !isAdminRole(role)) {
        await assertUserCanAccessConnection({
          accountId,
          userId,
          role,
          whatsappConfigId: convRes.rows[0].whatsapp_config_id,
          client,
        });
      }

      params.push(id, accountId);
      const res = await client.query(
        `UPDATE public.conversations
         SET ${sets.join(', ')}, updated_at = now()
         WHERE id = $${params.length - 1} AND account_id = $${params.length}
         RETURNING *`,
        params
      );
      return res.rows[0] ?? null;
    });

    if (updated === 'INVALID_ASSIGNEE') {
      return NextResponse.json(
        { error: 'Assigned user is not an active member of this workspace' },
        { status: 400 }
      );
    }

    if (!updated) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    return NextResponse.json({ conversation: updated });
  } catch (error) {
    return toErrorResponse(error);
  }
}
