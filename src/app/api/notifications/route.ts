import { NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { runWithTenantScope } from '@/lib/db/pool';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { getActiveNativeSession } from '@/lib/auth/session';

export async function GET(request: Request) {
  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const url = new URL(request.url);
  const countOnly = url.searchParams.get('countOnly') === '1';

  return runWithTenantScope(
    { accountId: session.accountId, userId: session.userId },
    async () => {
      const countRes = await query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM public.notifications
         WHERE account_id = $1 AND user_id = $2 AND read_at IS NULL`,
        [session.accountId, session.userId]
      );
      const unreadCount = Number(countRes.rows[0]?.cnt ?? 0);

      if (countOnly) {
        return NextResponse.json({ unreadCount });
      }

      const filter = url.searchParams.get('filter') === 'unread' ? 'unread' : 'all';
      const limit = Math.min(Number(url.searchParams.get('limit') || 50), 100);

      const { rows } = await query<Record<string, unknown>>(
        `SELECT n.*,
           c.name AS contact_name,
           c.phone AS contact_phone,
           c.wa_username AS contact_wa_username,
           p.full_name AS actor_full_name
         FROM public.notifications n
         LEFT JOIN public.contacts c ON c.id = n.contact_id
         LEFT JOIN public.profiles p ON p.user_id = n.actor_user_id AND p.account_id = n.account_id
         WHERE n.account_id = $1 AND n.user_id = $2
           ${filter === 'unread' ? 'AND n.read_at IS NULL' : ''}
         ORDER BY n.created_at DESC
         LIMIT $3`,
        [session.accountId, session.userId, limit]
      );

      const actorNames: Record<string, string> = {};
      const contactNames: Record<string, string> = {};
      for (const r of rows) {
        if (typeof r.actor_user_id === 'string' && typeof r.actor_full_name === 'string' && r.actor_full_name.trim()) {
          actorNames[r.actor_user_id] = r.actor_full_name.trim();
        }
        if (typeof r.contact_id === 'string') {
          const cname =
            (typeof r.contact_name === 'string' && r.contact_name.trim()) ||
            (typeof r.contact_phone === 'string' && r.contact_phone) ||
            '';
          if (cname) contactNames[r.contact_id] = cname;
        }
      }

      return NextResponse.json({
        notifications: rows,
        unreadCount,
        actorNames,
        contactNames,
      });
    }
  );
}

export async function PATCH(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const id = typeof body?.id === 'string' ? body.id : null;

  await runWithTenantScope(
    { accountId: session.accountId, userId: session.userId },
    async () => {
      if (id) {
        await query(
          `UPDATE public.notifications
           SET read_at = COALESCE(read_at, now())
           WHERE id = $1 AND account_id = $2 AND user_id = $3`,
          [id, session.accountId, session.userId]
        );
      } else {
        await query(
          `UPDATE public.notifications
           SET read_at = now()
           WHERE account_id = $1 AND user_id = $2 AND read_at IS NULL`,
          [session.accountId, session.userId]
        );
      }
    }
  );

  return NextResponse.json({ success: true });
}
