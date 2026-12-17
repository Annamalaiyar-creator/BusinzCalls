import { NextResponse } from 'next/server';

import { hashInviteToken } from '@/lib/auth/invitations';
import { withServiceTransaction } from '@/lib/db/pool';
import {
  checkRateLimit,
  getClientIp,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ token: string }> }
) {
  const ip = getClientIp(request);
  const limit = checkRateLimit(`peek:${ip}`, RATE_LIMITS.invitationPeek);
  if (!limit.success) return rateLimitResponse(limit);

  const { token } = await params;
  if (!token || typeof token !== 'string') {
    return NextResponse.json(
      { ok: false, reason: 'not_found' },
      { status: 404 }
    );
  }

  try {
    const { rows } = await withServiceTransaction('auth', async (client) => {
      await client.query("SELECT set_config('app.auth_lookup_fn', '1', true)");
      return client.query<{
        role: string;
        expires_at: string;
        accepted_at: string | null;
        redeemed_at: string | null;
        revoked_at?: string | null;
        account_name: string;
        invitee_email?: string | null;
        invitee_name?: string | null;
      }>(
        `SELECT role, expires_at::text AS expires_at,
                accepted_at::text AS accepted_at,
                redeemed_at::text AS redeemed_at,
                revoked_at::text AS revoked_at,
                account_name,
                invitee_email,
                invitee_name
         FROM public.peek_account_invitation_v2($1)`,
        [hashInviteToken(token)]
      );
    });

    const inv = rows[0];
    if (!inv) {
      return NextResponse.json({ ok: false, reason: 'not_found' });
    }
    if (inv.revoked_at) {
      return NextResponse.json({ ok: false, reason: 'revoked' });
    }
    if (inv.accepted_at || inv.redeemed_at) {
      return NextResponse.json({ ok: false, reason: 'used' });
    }
    if (new Date(inv.expires_at).getTime() <= Date.now()) {
      return NextResponse.json({ ok: false, reason: 'expired' });
    }

    return NextResponse.json({
      ok: true,
      account_name: inv.account_name,
      role: inv.role,
      expires_at: inv.expires_at,
      email: inv.invitee_email ?? undefined,
      invitee_name: inv.invitee_name ?? null,
    });
  } catch (error) {
    console.error('[peek] query error:', error);
    return NextResponse.json(
      { ok: false, reason: 'server_error' },
      { status: 500 }
    );
  }
}
