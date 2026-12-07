import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { assertCompanyOutboundAllowed } from '@/lib/entitlements/service';
import {
  assertFeatureEnabled,
  recordSimpleUsageMetric,
} from '@/lib/entitlements/quotas';
import { executeIntegrationTool } from '@/lib/integrations/tool-executor';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; toolId: string }> }
) {
  try {
    const { accountId, userId } = await requireRole('admin');
    await assertCompanyOutboundAllowed(accountId, 'crm_integrations');
    await assertFeatureEnabled(accountId, 'crm_integrations');
    const { id, toolId } = await params;
    const body = await request.json().catch(() => ({}));

    const input =
      body?.input && typeof body.input === 'object' && !Array.isArray(body.input)
        ? (body.input as Record<string, unknown>)
        : {};
    // Default write tools to dry-run in Testing Playground unless explicitly confirmed
    const dryRun = body?.confirmLiveWrite === true ? false : true;

    const result = await executeIntegrationTool({
      accountId,
      integrationId: id,
      toolId,
      input,
      userId,
      dryRun,
    });

    await recordSimpleUsageMetric({
      accountId,
      metricKey: 'crm_operations',
    }).catch(() => {});

    return NextResponse.json(result);
  } catch (err) {
    return toErrorResponse(err);
  }
}
