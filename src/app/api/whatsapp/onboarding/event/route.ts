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

    const nextStatus =
      event === 'CANCEL'
        ? 'cancelled'
        : event === 'ERROR'
          ? 'failed'
          : 'initiated';

    const updated = await withTenantTransaction({ accountId, userId }, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE public.whatsapp_onboarding_sessions
         SET status = CASE WHEN status = 'completed' THEN status ELSE $3 END,
             waba_id = COALESCE($4, waba_id),
             phone_number_id = COALESCE($5, phone_number_id),
             business_portfolio_id = COALESCE($6, business_portfolio_id),
             error_message = COALESCE($7, error_message),
             last_step = $8,
             updated_at = now()
         WHERE id = $1 AND account_id = $2`,
        [
          sessionId,
          accountId,
          nextStatus,
          typeof body?.wabaId === 'string' ? body.wabaId.trim() || null : null,
          typeof body?.phoneNumberId === 'string' ? body.phoneNumberId.trim() || null : null,
          typeof body?.businessId === 'string' ? body.businessId.trim() || null : null,
          typeof body?.errorMessage === 'string' ? body.errorMessage.trim().slice(0, 500) || null : null,
          `event:${event.toLowerCase()}`,
        ]
      );
      return (rowCount ?? 0) > 0;
    });

    if (!updated) {
      return NextResponse.json({ error: 'Onboarding session not found.' }, { status: 404 });
    }

    return NextResponse.json({ ok: true, status: nextStatus });
  } catch (err) {
    return toErrorResponse(err);
  }
}
