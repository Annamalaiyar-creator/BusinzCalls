import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { isBroadcastDeliveryInFlight } from '@/lib/whatsapp/broadcast-delivery-lease';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId } = await getCurrentAccount();
    return await runWithTenantScopeSafe({ accountId }, async () => {
      const { id } = await context.params;
      const { rows } = await query<{ id: string }>(
        `SELECT id FROM public.broadcasts WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [id, accountId]
      );
      if (!rows[0]) {
        return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });
      }
      const inFlight = await isBroadcastDeliveryInFlight(id);
      return NextResponse.json({ inFlight });
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
