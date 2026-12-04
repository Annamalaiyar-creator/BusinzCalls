import { NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/pool';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { generateInviteToken, inviteExpiresAt } from '@/lib/auth/invitations';
import {
  getActiveNativeSession,
  hasRequiredRole,
} from '@/lib/auth/session';

export async function GET() {
  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!hasRequiredRole(session.role, 'admin')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const { rows } = await withTenantTransaction(
    { accountId: session.accountId, userId: session.userId },
    (client) =>
      client.query(
        `SELECT id, email, role, expires_at AS "expiresAt", accepted_at AS "acceptedAt", created_at AS "createdAt"
         FROM public.account_invitations
         WHERE account_id = $1 AND accepted_at IS NULL AND redeemed_at IS NULL AND expires_at > now()
         ORDER BY created_at DESC`,
        [session.accountId]
      )
  );

  return NextResponse.json({ invitations: rows });
}

export async function POST(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!hasRequiredRole(session.role, 'admin')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const role = ['admin', 'agent', 'viewer'].includes(body?.role)
    ? (body.role as 'admin' | 'agent' | 'viewer')
    : 'agent';

  if (!email || !email.includes('@')) {
    return NextResponse.json({ error: 'Valid email is required.' }, { status: 400 });
  }

  const { token, hash } = generateInviteToken();
  const expiresAt = inviteExpiresAt(undefined);

  const { rows } = await withTenantTransaction(
    { accountId: session.accountId, userId: session.userId },
    (client) =>
      client.query(
        `INSERT INTO public.account_invitations (
           account_id, email, role, token_hash, created_by_user_id, invited_by, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $5, $6)
         RETURNING id, email, role, expires_at AS "expiresAt"`,
        [session.accountId, email, role, hash, session.userId, expiresAt.toISOString()]
      )
  );

  return NextResponse.json({ invitation: rows[0], token }, { status: 201 });
}
