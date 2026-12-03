import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { desc, eq } from 'drizzle-orm';
import { getDb, schema } from '@/lib/db';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  getActiveNativeSession,
  hasRequiredRole,
  hashToken,
} from '@/lib/auth/session';

export async function GET() {
  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!hasRequiredRole(session.role, 'admin')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const db = getDb();
  const rows = await db
    .select({
      id: schema.accountInvitations.id,
      email: schema.accountInvitations.email,
      role: schema.accountInvitations.role,
      expiresAt: schema.accountInvitations.expiresAt,
      acceptedAt: schema.accountInvitations.acceptedAt,
      createdAt: schema.accountInvitations.createdAt,
    })
    .from(schema.accountInvitations)
    .where(eq(schema.accountInvitations.accountId, session.accountId))
    .orderBy(desc(schema.accountInvitations.createdAt));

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

  const rawToken = crypto.randomBytes(24).toString('base64url');
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  const db = getDb();
  const [created] = await db
    .insert(schema.accountInvitations)
    .values({
      accountId: session.accountId,
      email,
      role,
      tokenHash,
      invitedBy: session.userId,
      expiresAt,
    })
    .returning({
      id: schema.accountInvitations.id,
      email: schema.accountInvitations.email,
      role: schema.accountInvitations.role,
      expiresAt: schema.accountInvitations.expiresAt,
    });

  return NextResponse.json({ invitation: created, token: rawToken }, { status: 201 });
}
