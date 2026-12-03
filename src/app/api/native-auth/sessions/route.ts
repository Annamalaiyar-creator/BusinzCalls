import { NextResponse } from 'next/server';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { getDb, schema } from '@/lib/db';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  getActiveNativeSession,
  revokeNativeSession,
} from '@/lib/auth/session';

export async function GET() {
  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = getDb();
  const rows = await db
    .select({
      id: schema.userSessions.id,
      ipAddress: schema.userSessions.ipAddress,
      userAgent: schema.userSessions.userAgent,
      createdAt: schema.userSessions.createdAt,
      lastSeenAt: schema.userSessions.lastSeenAt,
      expiresAt: schema.userSessions.expiresAt,
    })
    .from(schema.userSessions)
    .where(
      and(
        eq(schema.userSessions.userId, session.userId),
        isNull(schema.userSessions.revokedAt),
        gt(schema.userSessions.expiresAt, new Date())
      )
    )
    .orderBy(desc(schema.userSessions.lastSeenAt));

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
  const targetId = searchParams.get('id') || session.sessionId;
  const revoked = await revokeNativeSession(targetId, session.userId);
  if (!revoked) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }

  return NextResponse.json({ success: true, revokedSessionId: targetId });
}
