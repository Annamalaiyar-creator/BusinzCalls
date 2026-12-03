import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

/**
 * GET /api/whatsapp/webhook-logs
 *
 * Returns the 25 most recent sanitized webhook event logs for the
 * authenticated user's account. Never exposes raw payloads, secrets,
 * or customer message bodies.
 */
export async function GET() {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json(
        { error: t('common.unauthorized') },
        { status: 401 }
      );
    }

    const { data: profile } = await supabase
      .from('profiles')
      .select('account_id')
      .eq('user_id', user.id)
      .maybeSingle();

    const accountId = profile?.account_id as string | undefined;
    if (!accountId) {
      return NextResponse.json({ logs: [] });
    }

    const { data, error } = await supabase
      .from('whatsapp_webhook_logs')
      .select(
        'id, phone_number_id, field, api_version, event_type, is_test, is_dry_run, status, summary, created_at'
      )
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(25);

    if (error) {
      console.warn('[whatsapp/webhook-logs] query failed:', error.message);
      return NextResponse.json({ logs: [] });
    }

    return NextResponse.json({ logs: data ?? [] });
  } catch (err) {
    console.error('[whatsapp/webhook-logs] unexpected error:', err);
    return NextResponse.json(
      { error: t('common.internalServerError') },
      { status: 500 }
    );
  }
}
