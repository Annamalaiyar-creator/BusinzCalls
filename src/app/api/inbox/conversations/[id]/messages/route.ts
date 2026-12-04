import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { withTenantTransaction } from '@/lib/db/pool';
import {
  assertUserCanAccessConnection,
  isAdminRole,
} from '@/lib/whatsapp/connections';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId, role } = await getCurrentAccount();
    const { id } = await context.params;
    const url = new URL(request.url);
    const before = url.searchParams.get('before');
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 100)));

    const payload = await withTenantTransaction({ accountId, userId }, async (client) => {
      const convCheck = await client.query<{ id: string; whatsapp_config_id: string | null }>(
        `SELECT id, whatsapp_config_id FROM public.conversations WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [id, accountId]
      );
      if (!convCheck.rowCount) {
        return null;
      }
      if (convCheck.rows[0].whatsapp_config_id && !isAdminRole(role)) {
        await assertUserCanAccessConnection({
          accountId,
          userId,
          role,
          whatsappConfigId: convCheck.rows[0].whatsapp_config_id,
          client,
        });
      }

      if (before) {
        const olderRes = await client.query(
          `SELECT * FROM public.messages
           WHERE conversation_id = $1 AND created_at <= $2::timestamptz
           ORDER BY created_at DESC, id DESC
           LIMIT $3`,
          [id, before, limit]
        );
        return {
          messages: olderRes.rows.slice().reverse(),
        };
      }

      const msgRes = await client.query(
        `SELECT * FROM public.messages
         WHERE conversation_id = $1
         ORDER BY created_at ASC`,
        [id]
      );
      const reactRes = await client.query(
        `SELECT * FROM public.message_reactions
         WHERE conversation_id = $1
         ORDER BY created_at ASC`,
        [id]
      );
      const tplRes = await client.query(
        `SELECT * FROM public.message_templates
         WHERE account_id = $1 AND status = 'APPROVED'
         ORDER BY name ASC`,
        [accountId]
      );

      return {
        messages: msgRes.rows,
        reactions: reactRes.rows,
        templates: tplRes.rows,
      };
    });

    if (!payload) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    return NextResponse.json(payload);
  } catch (error) {
    return toErrorResponse(error);
  }
}
