import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { withTenantTransaction } from '@/lib/db/pool';

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }

    const { accountId, userId } = await requireRole('admin');
    const body = (await request.json().catch(() => null)) as {
      sessionId?: unknown;
      event?: unknown;
      wabaId?: unknown;
      phoneNumberId?: unknown;
      businessId?: unknown;
      errorMessage?: unknown;
    } | null;

    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
    const event = typeof body?.event === 'string' ? body.event.trim().toUpperCase() : '';
    if (!sessionId || !event) {
      return NextResponse.json({ error: 'sessionId and event are required.' }, { status: 400 });
    }

    const ALLOWED_EVENTS = new Set([
      'FINISH',
      'FINISH_ONLY_WABA',
      'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
      'CANCEL',
      'ERROR',
    ]);
    if (!ALLOWED_EVENTS.has(event)) {
      return NextResponse.json(
        { error: 'Unsupported onboarding event.' },
        { status: 400 }
      );
    }

    const nextStatus =
      event === 'CANCEL'
        ? 'cancelled'
        : event === 'ERROR'
          ? 'failed'
          : 'initiated';

    const outcome = await withTenantTransaction({ accountId, userId }, async (client) => {
      const { rows: sRows } = await client.query<{
        id: string;
        mode: 'embedded_signup' | 'coexistence';
        status: string;
        expires_at: string;
      }>(
        `SELECT id, mode, status, expires_at::text
         FROM public.whatsapp_onboarding_sessions
         WHERE id = $1 AND account_id = $2 AND user_id = $3
         FOR UPDATE`,
        [sessionId, accountId, userId]
      );
      const s = sRows[0];
      if (!s) {
        return { status: 404 as const, error: 'Onboarding session not found.' };
      }
      if (['completed', 'cancelled', 'failed', 'exchanging'].includes(s.status)) {
        return {
          status: 409 as const,
          error: `Onboarding session is already ${s.status}. Please start a new session.`,
        };
      }
      if (new Date(s.expires_at).getTime() <= Date.now()) {
        return { status: 410 as const, error: 'Onboarding session expired. Please restart.' };
      }
      if (
        event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' &&
        s.mode !== 'coexistence'
      ) {
        return {
          status: 409 as const,
          error: 'Coexistence event does not match the initiated onboarding mode.',
        };
      }

      await client.query(
        `UPDATE public.whatsapp_onboarding_sessions
         SET status = $4,
             waba_id = COALESCE($5, waba_id),
             phone_number_id = COALESCE($6, phone_number_id),
             business_portfolio_id = COALESCE($7, business_portfolio_id),
             error_message = COALESCE($8, error_message),
             last_step = $9,
             updated_at = now()
         WHERE id = $1 AND account_id = $2 AND user_id = $3`,
        [
          sessionId,
          accountId,
          userId,
          nextStatus,
          typeof body?.wabaId === 'string' ? body.wabaId.trim() || null : null,
          typeof body?.phoneNumberId === 'string' ? body.phoneNumberId.trim() || null : null,
          typeof body?.businessId === 'string' ? body.businessId.trim() || null : null,
          typeof body?.errorMessage === 'string' ? body.errorMessage.trim().slice(0, 500) || null : null,
          `event:${event.toLowerCase()}`,
        ]
      );
      return { status: 200 as const };
    });

    if (outcome.status !== 200) {
      return NextResponse.json({ error: outcome.error }, { status: outcome.status });
    }

    return NextResponse.json({ ok: true, status: nextStatus });
  } catch (err) {
    return toErrorResponse(err);
  }
}
