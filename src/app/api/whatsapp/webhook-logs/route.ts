import { NextResponse } from 'next/server';
import { toErrorResponse, withPermission } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';

export async function GET() {
  try {
    return await withPermission('integrations.manage', async ({ accountId }) => {
    try {
      const { rows } = await query(
        `SELECT id, phone_number_id, field, api_version, event_type,
                is_test, is_dry_run, status, summary, created_at
         FROM public.whatsapp_webhook_logs
         WHERE account_id = $1
         ORDER BY created_at DESC
         LIMIT 25`,
        [accountId]
      );
      return NextResponse.json({ logs: rows });
    } catch (error) {
      console.warn(
        '[whatsapp/webhook-logs] query failed:',
        error instanceof Error ? error.message : error
      );
      return NextResponse.json({ logs: [] });
    }
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
