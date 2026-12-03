import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { decrypt } from '@/lib/whatsapp/encryption';
import { isDeliverableUrl } from '@/lib/webhooks/ssrf';
import { buildAuthHeaders } from '@/lib/integrations/auth-headers';
import {
  INVALID_BASE_URL_MESSAGE,
  normalizeIntegrationBaseUrl,
} from '@/lib/integrations/base-url';

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(
      `integrations-test:${userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;
    const { data: integration, error } = await supabase
      .from('integrations')
      .select('*')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (error || !integration)
      return NextResponse.json({ error: 'Not found' }, { status: 404 });

    const start = Date.now();
    let result: { ok: boolean; status?: number; error?: string } = {
      ok: false,
    };
    try {
      if (!integration.base_url) throw new Error('base_url is required');
      const baseUrl = normalizeIntegrationBaseUrl(integration.base_url);
      // SSRF guard: never let an account point our server at itself or at
      // a private network.
      if (!baseUrl || !(await isDeliverableUrl(baseUrl)))
        throw new Error(INVALID_BASE_URL_MESSAGE);

      let credentials: Record<string, unknown> = {};
      if (integration.credentials) {
        try {
          credentials = JSON.parse(decrypt(integration.credentials));
        } catch {
          throw new Error(
            'Stored credentials could not be read; re-enter them'
          );
        }
      }

      const res = await fetch(`${baseUrl}/`, {
        method: 'GET',
        headers: buildAuthHeaders(integration.auth_type, credentials),
        // A redirect could lead to a private host or leak credentials.
        redirect: 'manual',
        signal: AbortSignal.timeout(10000),
      });
      await res.body?.cancel();
      result = {
        ok: res.ok,
        status: res.status,
        error: res.ok ? undefined : `HTTP ${res.status}`,
      };
    } catch (err) {
      result = {
        ok: false,
        error: err instanceof Error ? err.message : 'Connection failed',
      };
    }
    const elapsed = Date.now() - start;

    // Update integration status
    const { error: updateError } = await supabase
      .from('integrations')
      .update({
        status: result.ok ? 'connected' : 'error',
        last_tested_at: new Date().toISOString(),
        last_test_result: { ...result, responseTime: elapsed },
      })
      .eq('id', id)
      .eq('account_id', accountId);

    if (updateError)
      console.error('[integrations/test] failed to save result:', updateError);

    // Log
    const { error: logError } = await supabase
      .from('integration_sync_logs')
      .insert({
        integration_id: id,
        direction: 'outbound',
        entity_type: 'connection_test',
        status: result.ok ? 'success' : 'failed',
        error: result.error ?? null,
        duration_ms: elapsed,
      });
    if (logError)
      console.error('[integrations/test] failed to write log:', logError);

    return NextResponse.json({ ...result, responseTime: elapsed });
  } catch (err) {
    return toErrorResponse(err);
  }
}
