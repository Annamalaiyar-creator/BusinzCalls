import { NextResponse } from 'next/server';

import { hashInviteToken } from '@/lib/auth/invitations';
import { query } from '@/lib/db/pool';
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
    const { rows } = await query<{
      role: string;
      expires_at: string;
      accepted_at: string | null;
      account_name: string;
    }>(
      `SELECT i.role, i.expires_at::text AS expires_at, i.accepted_at::text AS accepted_at,
              a.name AS account_name
       FROM public.account_invitations i
       INNER JOIN public.accounts a ON a.id = i.account_id
       WHERE i.token_hash = $1
       LIMIT 1`,
      [hashInviteToken(token)]
    );

    const inv = rows[0];
    if (!inv) {
      return NextResponse.json({ ok: false, reason: 'not_found' });
    }
    if (inv.accepted_at) {
      return NextResponse.json({ ok: false, reason: 'used' });
    }
    if (new Date(inv.expires_at).getTime() <= Date.now()) {
      return NextResponse.json({ ok: false, reason: 'expired' });
    }

    return NextResponse.json({
      ok: true,
      accountName: inv.account_name,
      role: inv.role,
      expiresAt: inv.expires_at,
    });
  } catch (error) {
    console.error('[peek] query error:', error);
    return NextResponse.json(
      { ok: false, reason: 'server_error' },
      { status: 500 }
    );
  }
}
