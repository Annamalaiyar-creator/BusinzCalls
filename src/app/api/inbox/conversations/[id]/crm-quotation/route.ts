import { NextResponse } from 'next/server';
import { getCurrentEmployeeContext, toErrorResponse } from '@/lib/auth/account';
import { assertUserCanAccessConversation } from '@/lib/auth/resource-access';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { withTenantTransaction } from '@/lib/db/pool';
import { loadConversationSalesContext } from '@/lib/ai/sales-context';
import {
  fetchApprovedQuotationPdf,
  getConversationCrmQuotation,
  getQuotationAutomationSettings,
  processQuotationRequest,
} from '@/lib/quotations/automation-service';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId, role, permissions } = await getCurrentEmployeeContext();
    const { id: conversationId } = await context.params;
    await assertUserCanAccessConversation({ accountId, userId, role, permissions, conversationId });
    const { searchParams } = new URL(request.url);
    const quotation = await getConversationCrmQuotation(accountId, conversationId);

    if (searchParams.get('download') === 'pdf') {
      if (!quotation?.crmQuotationNumber || !quotation.integrationId) {
        return NextResponse.json({ error: 'No CRM quotation linked to this conversation.' }, { status: 404 });
      }
      const contactRow = await withTenantTransaction({ accountId }, async (client) => {
        const r = await client.query<{ phone: string | null }>(
          `SELECT c.phone FROM public.conversations conv
           JOIN public.contacts c ON c.id = conv.contact_id AND c.account_id = conv.account_id
           WHERE conv.id = $1 AND conv.account_id = $2 LIMIT 1`,
          [conversationId, accountId]
        );
        return r.rows[0] ?? null;
      });
      const pdfRes = await fetchApprovedQuotationPdf({
        accountId,
        integrationId: quotation.integrationId,
        reference: quotation.crmQuotationNumber,
        phone: contactRow?.phone ?? '',
      });
      if (!pdfRes.ok || !pdfRes.buffer) {
        return NextResponse.json({ error: pdfRes.error || 'PDF unavailable' }, { status: pdfRes.status });
      }
      return new NextResponse(new Uint8Array(pdfRes.buffer), {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${quotation.crmQuotationNumber}.pdf"`,
        },
      });
    }

    const [salesContext, settings] = await Promise.all([
      loadConversationSalesContext(accountId, conversationId),
      getQuotationAutomationSettings(accountId),
    ]);
    return NextResponse.json({
      quotation,
      salesContext,
      crmConnected: Boolean(settings.integrationId),
      automationMode: settings.mode,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { accountId, userId, role, permissions } = await getCurrentEmployeeContext();
    const { id: conversationId } = await context.params;
    await assertUserCanAccessConversation({ accountId, userId, role, permissions, conversationId });
    const body = (await request.json().catch(() => ({}))) as {
      items?: Array<{ code: string; quantity: number }>;
      discountRequested?: boolean;
    };

    const [contactRow, salesCtx] = await Promise.all([
      withTenantTransaction({ accountId }, async (client) => {
        const r = await client.query<{ name: string | null; phone: string | null; email: string | null }>(
          `SELECT c.name, c.phone, c.email FROM public.conversations conv
           JOIN public.contacts c ON c.id = conv.contact_id AND c.account_id = conv.account_id
           WHERE conv.id = $1 AND conv.account_id = $2 LIMIT 1`,
          [conversationId, accountId]
        );
        return r.rows[0] ?? null;
      }),
      loadConversationSalesContext(accountId, conversationId),
    ]);

    const items =
      Array.isArray(body.items) && body.items.length > 0
        ? body.items
        : salesCtx?.quotationLineItems && salesCtx.quotationLineItems.length > 0
          ? salesCtx.quotationLineItems.map((i) => ({ code: i.code, quantity: i.quantity }))
          : salesCtx?.productCode && salesCtx?.requestedQuantity
            ? [{ code: salesCtx.productCode, quantity: salesCtx.requestedQuantity }]
            : [];

    const result = await processQuotationRequest({
      accountId,
      conversationId,
      customerName: salesCtx?.customerName ?? contactRow?.name,
      phone: contactRow?.phone ?? '',
      email: salesCtx?.email ?? contactRow?.email,
      gstin: salesCtx?.gstin,
      deliveryAddress: salesCtx?.deliveryAddress ?? salesCtx?.deliveryLocation,
      billingAddress: salesCtx?.billingAddress,
      leadId: salesCtx?.linkedCrmLeadId,
      items,
      discountRequested: body.discountRequested,
      forceSubmit: true,
    });

    if (result.status === 'failed') {
      return NextResponse.json({ error: result.error }, { status: 422 });
    }
    return NextResponse.json(result);
  } catch (err) {
    return toErrorResponse(err);
  }
}
