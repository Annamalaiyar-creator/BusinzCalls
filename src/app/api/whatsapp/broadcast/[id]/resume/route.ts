import { NextResponse } from 'next/server';
import { after } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { assertCompanyOutboundAllowed } from '@/lib/entitlements/service';
import { assertFeatureEnabled } from '@/lib/entitlements/quotas';
import {
  BroadcastError,
  deliverBroadcast,
  finalizeBroadcastStatus,
} from '@/lib/whatsapp/broadcast-core';
import {
  claimBroadcastDelivery,
  markBroadcastSending,
  planBroadcastResume,
  releaseBroadcastDelivery,
  RESUME_SCOPES,
  type ResumeScope,
} from '@/lib/whatsapp/broadcast-resume';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export const maxDuration = 300;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  let claimedId: string | null = null;

  try {
    const { accountId, userId } = await requireRole('agent');
    await assertCompanyOutboundAllowed(accountId, 'broadcasts');
    await assertFeatureEnabled(accountId, 'broadcasts');

    const limit = checkRateLimit(
      `broadcast-resume:${userId}`,
      RATE_LIMITS.broadcast
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const scope: ResumeScope = RESUME_SCOPES.includes(body?.scope)
      ? body.scope
      : 'pending';

    const claimed = await claimBroadcastDelivery(accountId, id);
    if (!claimed) {
      return NextResponse.json(
        { error: t('broadcast.alreadyRunning') },
        { status: 409 }
      );
    }
    claimedId = id;

    const { plan, remaining, unsendable } = await planBroadcastResume(
      accountId,
      id,
      scope
    );

    await markBroadcastSending(id);
    claimedId = null;

    after(async () => {
      try {
        await deliverBroadcast(plan);
      } catch (err) {
        console.error(
          '[broadcast-resume] delivery threw:',
          err instanceof Error ? err.message : err
        );
        await finalizeBroadcastStatus(id).catch(() => {});
      } finally {
        await releaseBroadcastDelivery(id);
      }
    });

    return NextResponse.json(
      {
        success: true,
        broadcast_id: id,
        scope,
        resuming: plan.planned.length,
        remaining,
        unsendable,
      },
      { status: 202 }
    );
  } catch (error) {
    if (claimedId) {
      await releaseBroadcastDelivery(claimedId).catch(() => {});
    }
    if (error instanceof BroadcastError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }
    console.error('Error in broadcast resume POST:', error);
    return toErrorResponse(error);
  }
}
