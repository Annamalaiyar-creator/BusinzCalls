import { NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getActiveNativeSession } from '@/lib/auth/session';
import { isAdminRole } from '@/lib/whatsapp/connections';

export async function GET(request: Request) {
  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const whatsappConfigId = searchParams.get('whatsapp_config_id')?.trim() || null;

  const params: unknown[] = [session.accountId];
  const filters: string[] = ['account_id = $1', 'unread_count > 0'];
  if (whatsappConfigId) {
    params.push(whatsappConfigId);
    filters.push(`whatsapp_config_id = $${params.length}`);
  }
  if (!isAdminRole(session.role)) {
    params.push(session.userId);
    filters.push(
      `whatsapp_config_id IN (
         SELECT whatsapp_config_id FROM public.whatsapp_account_assignments
         WHERE account_id = $1 AND user_id = $${params.length}
       )`
    );
  }

  const { rows } = await query<{ id: string }>(
    `SELECT id
     FROM public.conversations
     WHERE ${filters.join(' AND ')}`,
    params
  );

  return NextResponse.json({
    ids: rows.map((r) => r.id),
    count: rows.length,
  });
}
