import { NextResponse } from 'next/server';
import { toErrorResponse, withRole } from '@/lib/auth/account';
import { assertCompanyOutboundAllowed } from '@/lib/entitlements/service';
import { assertFeatureEnabled } from '@/lib/entitlements/quotas';
import { query } from '@/lib/db/pool';
import {
  acquireWizardDeliveryLease,
  renewWizardDeliveryLease,
} from '@/lib/whatsapp/broadcast-delivery-lease';

export async function POST(request: Request) {
  try {
    return await withRole('agent', async ({ accountId }) => {
    await assertCompanyOutboundAllowed(accountId, 'broadcasts');
    await assertFeatureEnabled(accountId, 'broadcasts');
    const body = (await request.json()) as {
      action?: 'acquire' | 'renew';
      broadcastId?: string;
      leaseToken?: string;
    };

    if (!body.broadcastId) {
      return NextResponse.json(
        { error: 'broadcastId is required' },
        { status: 400 }
      );
    }

    const { rows } = await query<{ id: string }>(
      `SELECT id FROM public.broadcasts WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [body.broadcastId, accountId]
    );
    if (!rows[0]) {
      return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });
    }

    const result =
      body.action === 'renew' && body.leaseToken
        ? await renewWizardDeliveryLease(body.broadcastId, body.leaseToken)
        : await acquireWizardDeliveryLease(body.broadcastId);

    return NextResponse.json(result);
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
