import { NextResponse } from 'next/server';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId } = await getCurrentAccount();
    const { id } = await context.params;

    const bcRes = await query<Record<string, unknown>>(
      `SELECT * FROM public.broadcasts WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [id, accountId]
    );
    const broadcast = bcRes.rows[0];
    if (!broadcast) {
      return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });
    }

    const recRes = await withTenantTransaction({ accountId }, (client) =>
      client.query<Record<string, unknown>>(
        `SELECT r.*,
           CASE WHEN c.id IS NOT NULL THEN row_to_json(c.*) ELSE NULL END AS contact
         FROM public.broadcast_recipients r
         LEFT JOIN public.contacts c ON c.id = r.contact_id
         WHERE r.broadcast_id = $1
         ORDER BY r.created_at DESC, r.id ASC`,
        [id]
      )
    );

    const leaseUntil =
      typeof broadcast.delivery_lease_until === 'string'
        ? broadcast.delivery_lease_until
        : null;

    return NextResponse.json({
      broadcast,
      recipients: recRes.rows,
      inFlight: Boolean(
        leaseUntil && new Date(leaseUntil).getTime() > Date.now()
      ),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId } = await requireRole('agent');
    const { id } = await context.params;
    const body = await request.json().catch(() => null);

    // Verify ownership
    const check = await query(
      `SELECT id FROM public.broadcasts WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [id, accountId]
    );
    if (!check.rowCount) {
      return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });
    }

    if (Array.isArray(body?.recipientUpdates)) {
      for (const upd of body.recipientUpdates as Array<{
        id: string;
        status: string;
        sent_at?: string | null;
        whatsapp_message_id?: string | null;
        error_message?: string | null;
      }>) {
        await query(
          `UPDATE public.broadcast_recipients
           SET status = $1,
               sent_at = COALESCE($2::timestamptz, sent_at),
               whatsapp_message_id = COALESCE($3, whatsapp_message_id),
               error_message = $4
           WHERE id = $5 AND broadcast_id = $6`,
          [
            upd.status,
            upd.sent_at ?? null,
            upd.whatsapp_message_id ?? null,
            upd.error_message ?? null,
            upd.id,
            id,
          ]
        );
      }
    }

    if (typeof body?.status === 'string') {
      const heldLease = body.heldLease;
      if (heldLease === null) {
        await query(
          `UPDATE public.broadcasts
           SET status = $1, delivery_lease_until = NULL, updated_at = now()
           WHERE id = $2 AND account_id = $3 AND delivery_lease_until IS NULL`,
          [body.status, id, accountId]
        );
      } else if (typeof heldLease === 'string') {
        await query(
          `UPDATE public.broadcasts
           SET status = $1, delivery_lease_until = NULL, updated_at = now()
           WHERE id = $2 AND account_id = $3 AND delivery_lease_until = $4::timestamptz`,
          [body.status, id, accountId, heldLease]
        );
      } else {
        await query(
          `UPDATE public.broadcasts
           SET status = $1, delivery_lease_until = NULL, updated_at = now()
           WHERE id = $2 AND account_id = $3`,
          [body.status, id, accountId]
        );
      }
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId } = await requireRole('agent');
    const { id } = await context.params;
    const res = await query(
      `DELETE FROM public.broadcasts WHERE id = $1 AND account_id = $2`,
      [id, accountId]
    );
    if (!res.rowCount) {
      return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
