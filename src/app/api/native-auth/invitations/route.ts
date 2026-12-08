import { NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/pool';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { generateInviteToken, inviteExpiresAt } from '@/lib/auth/invitations';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { assertCompanyOperationalWrite } from '@/lib/entitlements/service';
import {
  commitResourceReservation,
  releaseResourceReservation,
  reserveResourceQuota,
} from '@/lib/entitlements/quotas';

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    const { rows } = await withTenantTransaction(
      { accountId: ctx.accountId, userId: ctx.userId },
      (client) =>
        client.query(
          `SELECT id, email, role, expires_at AS "expiresAt", accepted_at AS "acceptedAt", created_at AS "createdAt"
           FROM public.account_invitations
           WHERE account_id = $1 AND accepted_at IS NULL AND redeemed_at IS NULL AND expires_at > now()
           ORDER BY created_at DESC`,
          [ctx.accountId]
        )
    );

    return NextResponse.json({ invitations: rows });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }

    const ctx = await requireRole('admin');
    await assertCompanyOperationalWrite(ctx.accountId);

    const body = await request.json().catch(() => null);
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const role = ['admin', 'agent', 'viewer'].includes(body?.role)
      ? (body.role as 'admin' | 'agent' | 'viewer')
      : 'agent';

    if (!email || !email.includes('@')) {
      return NextResponse.json({ error: 'Valid email is required.' }, { status: 400 });
    }

    const empResv = await reserveResourceQuota({
      accountId: ctx.accountId,
      resourceKey: 'employees',
    });
    const roleResv =
      role === 'admin'
        ? await reserveResourceQuota({ accountId: ctx.accountId, resourceKey: 'admins' }).catch(
            async (err) => {
              await releaseResourceReservation(empResv.reservationId);
              throw err;
            }
          )
        : null;

    const { token, hash } = generateInviteToken();
    const expiresAt = inviteExpiresAt(undefined);

    try {
      const { rows } = await withTenantTransaction(
        { accountId: ctx.accountId, userId: ctx.userId },
        (client) =>
          client.query(
            `INSERT INTO public.account_invitations (
               account_id, email, role, token_hash, created_by_user_id, invited_by, expires_at
             ) VALUES ($1, $2, $3, $4, $5, $5, $6)
             RETURNING id, email, role, expires_at AS "expiresAt"`,
            [ctx.accountId, email, role, hash, ctx.userId, expiresAt.toISOString()]
          )
      );

      await commitResourceReservation(empResv.reservationId);
      if (roleResv) await commitResourceReservation(roleResv.reservationId);

      return NextResponse.json({ invitation: rows[0], token }, { status: 201 });
    } catch (err) {
      await releaseResourceReservation(empResv.reservationId);
      if (roleResv) await releaseResourceReservation(roleResv.reservationId);
      throw err;
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}
