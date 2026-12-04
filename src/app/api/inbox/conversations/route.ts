import { NextResponse } from 'next/server';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenantTransaction } from '@/lib/db/pool';
import {
  assertUserCanAccessConnection,
  isAdminRole,
} from '@/lib/whatsapp/connections';

export async function GET(request: Request) {
  try {
    const { accountId, userId, role } = await getCurrentAccount();
    const { searchParams } = new URL(request.url);
    const whatsappConfigId = searchParams.get('whatsapp_config_id')?.trim() || null;

    const { conversations, contactTags } = await withTenantTransaction(
      { accountId, userId },
      async (client) => {
        if (whatsappConfigId) {
          await assertUserCanAccessConnection({
            accountId,
            userId,
            role,
            whatsappConfigId,
            client,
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

        const convRes = await client.query<{ contact_id: string } & Record<string, unknown>>(
          `SELECT c.*,
             CASE WHEN ct.id IS NOT NULL THEN row_to_json(ct.*) ELSE NULL END AS contact,
             CASE WHEN pr.id IS NOT NULL THEN row_to_json(pr.*) ELSE NULL END AS assignee,
             wc.display_name AS whatsapp_account_name,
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

        const tagsMap: Record<string, Array<{ id: string; name: string; color: string }>> = {};
        if (contactIds.length > 0) {
          const ctRes = await client.query<{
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
            if (!tagsMap[row.contact_id]) tagsMap[row.contact_id] = [];
            tagsMap[row.contact_id].push({
              id: row.id,
              name: row.name,
              color: row.color,
            });
          }
        }

        return { conversations: convRes.rows, contactTags: tagsMap };
      }
    );

    return NextResponse.json({
      conversations,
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
    const result = await withTenantTransaction({ accountId, userId }, async (client) => {
      if (whatsappConfigId && !isAdminRole(role)) {
        await assertUserCanAccessConnection({
          accountId,
          userId,
          role,
          whatsappConfigId,
          client,
        });
      } else if (!whatsappConfigId && !isAdminRole(role)) {
        // Non-admin agents cannot create connection-less conversations
        const { rows: assigned } = await client.query<{ whatsapp_config_id: string }>(
          `SELECT whatsapp_config_id FROM public.whatsapp_account_assignments
           WHERE account_id = $1 AND user_id = $2
           LIMIT 1`,
          [accountId, userId]
        );
        if (assigned.length === 0) {
          await assertUserCanAccessConnection({
            accountId,
            userId,
            role,
            whatsappConfigId: '00000000-0000-0000-0000-000000000000',
            client,
          });
        }
      }

      const existing = whatsappConfigId
        ? await client.query(
            `SELECT * FROM public.conversations
             WHERE account_id = $1 AND contact_id = $2 AND whatsapp_config_id = $3
             ORDER BY created_at ASC
             LIMIT 1`,
            [accountId, contactId, whatsappConfigId]
          )
        : await client.query(
            `SELECT * FROM public.conversations
             WHERE account_id = $1 AND contact_id = $2
             ORDER BY created_at ASC
             LIMIT 1`,
            [accountId, contactId]
          );
      if (existing.rows[0]) {
        return { conversation: existing.rows[0], status: 200 };
      }

      const inserted = await client.query(
        `INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id)
         VALUES ($1, $2, $3, $4)
         RETURNING *`,
        [accountId, userId, contactId, whatsappConfigId]
      );
      return { conversation: inserted.rows[0], status: 201 };
    });

    return NextResponse.json({ conversation: result.conversation }, { status: result.status });
  } catch (error) {
    return toErrorResponse(error);
  }
}
