import { NextResponse } from 'next/server';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import {
  assertUserCanAccessConnection,
  isAdminRole,
} from '@/lib/whatsapp/connections';

export async function GET(request: Request) {
  try {
    const { accountId, userId, role } = await getCurrentAccount();
    const { searchParams } = new URL(request.url);
    const whatsappConfigId = searchParams.get('whatsapp_config_id')?.trim() || null;

    if (whatsappConfigId && !isAdminRole(role)) {
      await assertUserCanAccessConnection({
        accountId,
        userId,
        role,
        whatsappConfigId,
      });
    }

    const params: unknown[] = [accountId];
    const filters: string[] = ['c.account_id = $1'];
    if (whatsappConfigId) {
      params.push(whatsappConfigId);
      filters.push(`c.whatsapp_config_id = $${params.length}`);
    }
    if (!isAdminRole(role)) {
      params.push(userId);
      filters.push(
        `c.whatsapp_config_id IN (
           SELECT whatsapp_config_id FROM public.whatsapp_account_assignments
           WHERE account_id = $1 AND user_id = $${params.length}
         )`
      );
    }

    const convRes = await query<{ contact_id: string } & Record<string, unknown>>(
      `SELECT c.*,
         CASE WHEN ct.id IS NOT NULL THEN row_to_json(ct.*) ELSE NULL END AS contact,
         CASE WHEN pr.id IS NOT NULL THEN row_to_json(pr.*) ELSE NULL END AS assignee,
         COALESCE(wc.display_name, wc.display_phone_number, wc.phone_number_id) AS whatsapp_account_name,
         wc.display_phone_number AS whatsapp_display_phone
       FROM public.conversations c
       LEFT JOIN public.contacts ct ON ct.id = c.contact_id
       LEFT JOIN public.profiles pr ON pr.user_id = c.assigned_agent_id AND pr.account_id = c.account_id
       LEFT JOIN public.whatsapp_config wc ON wc.id = c.whatsapp_config_id
       WHERE ${filters.join(' AND ')}
       ORDER BY c.last_message_at DESC NULLS LAST, c.created_at DESC`,
      params
    );

    const contactIds = [
      ...new Set(convRes.rows.map((r) => r.contact_id).filter(Boolean)),
    ];

    const contactTags: Record<string, Array<{ id: string; name: string; color: string }>> = {};
    if (contactIds.length > 0) {
      const ctRes = await query<{
        contact_id: string;
        id: string;
        name: string;
        color: string;
      }>(
        `SELECT ct.contact_id, t.id, t.name, t.color
         FROM public.contact_tags ct
         JOIN public.tags t ON t.id = ct.tag_id
         WHERE ct.contact_id = ANY($1::uuid[])`,
        [contactIds]
      );
      for (const row of ctRes.rows) {
        if (!contactTags[row.contact_id]) contactTags[row.contact_id] = [];
        contactTags[row.contact_id].push({
          id: row.id,
          name: row.name,
          color: row.color,
        });
      }
    }

    return NextResponse.json({
      conversations: convRes.rows,
      contactTags,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId, role } = await requireRole('agent');
    const body = await request.json().catch(() => null);
    const contactId = typeof body?.contactId === 'string' ? body.contactId : '';
    const whatsappConfigId =
      typeof body?.whatsappConfigId === 'string' && body.whatsappConfigId.trim()
        ? body.whatsappConfigId.trim()
        : null;
    if (!contactId) {
      return NextResponse.json({ error: 'contactId is required' }, { status: 400 });
    }
    if (whatsappConfigId && !isAdminRole(role)) {
      await assertUserCanAccessConnection({
        accountId,
        userId,
        role,
        whatsappConfigId,
      });
    }

    const existing = whatsappConfigId
      ? await query(
          `SELECT * FROM public.conversations
           WHERE account_id = $1 AND contact_id = $2 AND whatsapp_config_id = $3
           ORDER BY created_at ASC
           LIMIT 1`,
          [accountId, contactId, whatsappConfigId]
        )
      : await query(
          `SELECT * FROM public.conversations
           WHERE account_id = $1 AND contact_id = $2
           ORDER BY created_at ASC
           LIMIT 1`,
          [accountId, contactId]
        );
    if (existing.rows[0]) {
      return NextResponse.json({ conversation: existing.rows[0] });
    }

    const inserted = await query(
      `INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [accountId, userId, contactId, whatsappConfigId]
    );
    return NextResponse.json({ conversation: inserted.rows[0] }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
