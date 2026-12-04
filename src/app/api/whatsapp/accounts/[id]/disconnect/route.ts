import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { withTenantTransaction } from '@/lib/db/pool';
import { recordConnectionAudit } from '@/lib/whatsapp/connections';

/**
 * POST /api/whatsapp/accounts/[id]/disconnect
 *
 * Safely disconnects BusinzCalls access for a WhatsApp connection without
 * deregistering the customer's WhatsApp Business App number from Meta.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }

    const { id } = await context.params;
    const { accountId, userId } = await requireRole('admin');

    const updated = await withTenantTransaction({ accountId, userId }, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE public.whatsapp_config
         SET status = 'disconnected',
             is_active = false,
             connection_state = 'disconnected',
             updated_at = now()
         WHERE id = $1 AND account_id = $2`,
        [id, accountId]
      );
      if ((rowCount ?? 0) === 0) return false;

      await recordConnectionAudit({
        accountId,
        whatsappConfigId: id,
        actorUserId: userId,
        action: 'connection_disconnected',
        details: { preserved_meta_registration: true },
        client,
      });
      return true;
    });

    if (!updated) {
      return NextResponse.json({ error: 'WhatsApp account not found.' }, { status: 404 });
    }

    return NextResponse.json({ ok: true, connection_state: 'disconnected' });
  } catch (err) {
    return toErrorResponse(err);
  }
}
