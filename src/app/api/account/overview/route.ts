import { NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { runWithTenantScope } from '@/lib/db/pool';
import { getActiveNativeSession } from '@/lib/auth/session';

export async function GET() {
  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { rows } = await runWithTenantScope(
    { accountId: session.accountId, userId: session.userId },
    () =>
      query<{
        templates: string;
        templates_pending: string;
        tags: string;
        custom_fields: string;
        whatsapp_configured: boolean;
      }>(
        `SELECT
           (SELECT COUNT(*)::text FROM public.message_templates WHERE account_id = $1) AS templates,
           (SELECT COUNT(*)::text FROM public.message_templates WHERE account_id = $1 AND status = 'PENDING') AS templates_pending,
           (SELECT COUNT(*)::text FROM public.tags WHERE account_id = $1) AS tags,
           (SELECT COUNT(*)::text FROM public.custom_fields WHERE account_id = $1) AS custom_fields,
           EXISTS(SELECT 1 FROM public.whatsapp_config WHERE account_id = $1 AND phone_number_id IS NOT NULL) AS whatsapp_configured`,
        [session.accountId]
      )
  );

  const row = rows[0];
  return NextResponse.json({
    templates: Number(row?.templates ?? 0),
    templatesPending: Number(row?.templates_pending ?? 0),
    tags: Number(row?.tags ?? 0),
    customFields: Number(row?.custom_fields ?? 0),
    whatsappConfigured: Boolean(row?.whatsapp_configured),
  });
}
