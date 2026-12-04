import { NextResponse } from 'next/server';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';

export async function GET() {
  try {
    const { accountId } = await getCurrentAccount();

    const convRes = await query<{ contact_id: string } & Record<string, unknown>>(
      `SELECT c.*,
         CASE WHEN ct.id IS NOT NULL THEN row_to_json(ct.*) ELSE NULL END AS contact,
         CASE WHEN pr.id IS NOT NULL THEN row_to_json(pr.*) ELSE NULL END AS assignee
       FROM public.conversations c
       LEFT JOIN public.contacts ct ON ct.id = c.contact_id
       LEFT JOIN public.profiles pr ON pr.user_id = c.assigned_agent_id AND pr.account_id = c.account_id
       WHERE c.account_id = $1
       ORDER BY c.last_message_at DESC NULLS LAST, c.created_at DESC`,
      [accountId]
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
    const { accountId, userId } = await requireRole('agent');
    const body = await request.json().catch(() => null);
    const contactId = typeof body?.contactId === 'string' ? body.contactId : '';
    if (!contactId) {
      return NextResponse.json({ error: 'contactId is required' }, { status: 400 });
    }

    const existing = await query(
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
      `INSERT INTO public.conversations (account_id, user_id, contact_id)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [accountId, userId, contactId]
    );
    return NextResponse.json({ conversation: inserted.rows[0] }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
