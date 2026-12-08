import { NextResponse } from 'next/server';
import { requireSuperAdmin, toAdminErrorResponse } from '@/lib/admin/auth';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  evaluateAndDispatchUsageAlerts,
  getSystemHealthSnapshot,
  listAiProviderPricing,
  upsertAiProviderPricing,
} from '@/lib/admin/monitoring';

export async function GET(request: Request) {
  try {
    await requireSuperAdmin({
      allowedRoles: ['super_admin', 'support_admin', 'billing_admin'],
    });
    const url = new URL(request.url);
    const refresh = url.searchParams.get('refresh') === '1';

    const [health, pricing] = await Promise.all([
      getSystemHealthSnapshot(refresh),
      listAiProviderPricing(),
    ]);

    return NextResponse.json({ health, pricing });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const admin = await requireSuperAdmin({
      allowedRoles: ['super_admin', 'billing_admin'],
    });
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    if (body.action === 'evaluate_alerts') {
      const result = await evaluateAndDispatchUsageAlerts();
      return NextResponse.json({ success: true, ...result });
    }

    if (
      body.action === 'upsert_pricing' &&
      typeof body.provider === 'string' &&
      typeof body.model === 'string'
    ) {
      const res = await upsertAiProviderPricing({
        provider: body.provider,
        model: body.model,
        inputPricePer1m: Number(body.inputPricePer1m ?? 0),
        outputPricePer1m: Number(body.outputPricePer1m ?? 0),
        currency: typeof body.currency === 'string' ? body.currency : 'USD',
        admin,
        ipAddress:
          request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
      });
      return NextResponse.json({ success: true, ...res }, { status: 201 });
    }

    return NextResponse.json({ error: 'Unsupported action' }, { status: 400 });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
