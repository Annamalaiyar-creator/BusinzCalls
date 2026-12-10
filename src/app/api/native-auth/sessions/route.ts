import { NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/pool';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  getActiveNativeSession,
  revokeAllUserSessions,
  revokeNativeSession,
  SESSION_COOKIE_NAME,
} from '@/lib/auth/session';

export async function GET() {
  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { rows } = await withTenantTransaction(
    { accountId: session.accountId, userId: session.userId },
    (client) =>
      client.query<{
        id: string;
        ipAddress: string | null;
        userAgent: string | null;
        createdAt: string;
        lastSeenAt: string;
        expiresAt: string;
      }>(
        `SELECT id,
                ip_address AS "ipAddress",
                user_agent AS "userAgent",
                created_at AS "createdAt",
                last_seen_at AS "lastSeenAt",
                expires_at AS "expiresAt"
         FROM public.user_sessions
         WHERE user_id = $1
           AND revoked_at IS NULL
           AND expires_at > now()
         ORDER BY last_seen_at DESC`,
        [session.userId]
      )
  );

  return NextResponse.json({
    currentSessionId: session.sessionId,
    sessions: rows,
  });
}

export async function DELETE(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  if (searchParams.get('all') === '1') {
    await revokeAllUserSessions(session.userId);
    const res = NextResponse.json({ success: true, revokedAll: true });
    res.cookies.delete(SESSION_COOKIE_NAME);
    return res;
  }

  const targetId = searchParams.get('id') || session.sessionId;
  const revoked = await revokeNativeSession(targetId, session.userId);
  if (!revoked) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }

  return NextResponse.json({ success: true, revokedSessionId: targetId });
}
