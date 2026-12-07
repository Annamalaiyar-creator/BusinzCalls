import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { assertCompanyOperationalWrite } from '@/lib/entitlements/service';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  getQuotationAutomationSettings,
  saveQuotationAutomationSettings,
  type QuotationAutomationSettings,
} from '@/lib/quotations/automation-service';

export async function GET() {
  try {
    const { accountId, role } = await requireRole('admin');
    await assertCompanyOperationalWrite(accountId, 'crm_integrations');
    const settings = await getQuotationAutomationSettings(accountId);
    return NextResponse.json({ settings, role });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { accountId, role } = await requireRole('admin');
    await assertCompanyOperationalWrite(accountId, 'crm_integrations');
    const body = (await request.json().catch(() => null)) as Partial<QuotationAutomationSettings> | null;
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }
    const settings = await saveQuotationAutomationSettings(accountId, role, body);
    return NextResponse.json({ settings });
  } catch (err) {
    if (err instanceof Error && err.message.includes('workspace owner')) {
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
    return toErrorResponse(err);
  }
}
