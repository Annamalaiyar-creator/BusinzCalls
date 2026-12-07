import { withTenantTransaction } from '@/lib/db/pool';

export interface ConversationSalesContext {
  accountId: string;
  conversationId: string;
  selectedProductId: string | null;
  productCode: string | null;
  productName: string | null;
  requestedQuantity: number | null;
  unit: string | null;
  branchPreference: string | null;
  deliveryLocation: string | null;
  customerName: string | null;
  companyName: string | null;
  email: string | null;
  alternativePhone: string | null;
  lastVerifiedStockAt: string | null;
  lastVerifiedPriceAt: string | null;
  stockSnapshot: Record<string, unknown> | null;
  pricingSnapshot: Record<string, unknown> | null;
  quotationLineItems: Array<{ code: string; name: string; quantity: number; unit: string; unitPrice?: number; gstRate?: number | null }>;
  billingAddress: string | null;
  deliveryAddress: string | null;
  gstin: string | null;
  linkedCrmLeadId: string | null;
  linkedCrmQuotationId: string | null;
  updatedAt: string | null;
}

const STALE_MS = 15 * 60 * 1000;

export async function loadConversationSalesContext(
  accountId: string,
  conversationId: string
): Promise<ConversationSalesContext | null> {
  if (!accountId || !conversationId) return null;
  try {
    return await withTenantTransaction({ accountId }, async (client) => {
      const { rows } = await client.query<{
        account_id: string;
        conversation_id: string;
        selected_product_id: string | null;
        product_code: string | null;
        product_name: string | null;
        requested_quantity: string | null;
        unit: string | null;
        branch_preference: string | null;
        delivery_location: string | null;
        customer_name: string | null;
        company_name: string | null;
        email: string | null;
        alternative_phone: string | null;
        last_verified_stock_at: string | null;
        last_verified_price_at: string | null;
        stock_snapshot: Record<string, unknown> | null;
        pricing_snapshot: Record<string, unknown> | null;
        quotation_line_items: Array<{ code: string; name: string; quantity: number; unit: string; unitPrice?: number; gstRate?: number | null }> | null;
        billing_address: string | null;
        delivery_address: string | null;
        gstin: string | null;
        linked_crm_lead_id: string | null;
        linked_crm_quotation_id: string | null;
        updated_at: string | null;
      }>(
        `SELECT * FROM public.conversation_sales_context
         WHERE account_id = $1 AND conversation_id = $2 LIMIT 1`,
        [accountId, conversationId]
      );
      const r = rows[0];
      if (!r) return null;
      return {
        accountId: r.account_id,
        conversationId: r.conversation_id,
        selectedProductId: r.selected_product_id,
        productCode: r.product_code,
        productName: r.product_name,
        requestedQuantity: r.requested_quantity !== null ? Number(r.requested_quantity) : null,
        unit: r.unit,
        branchPreference: r.branch_preference,
        deliveryLocation: r.delivery_location,
        customerName: r.customer_name,
        companyName: r.company_name,
        email: r.email,
        alternativePhone: r.alternative_phone,
        lastVerifiedStockAt: r.last_verified_stock_at,
        lastVerifiedPriceAt: r.last_verified_price_at,
        stockSnapshot: r.stock_snapshot,
        pricingSnapshot: r.pricing_snapshot,
        quotationLineItems: Array.isArray(r.quotation_line_items) ? r.quotation_line_items : [],
        billingAddress: r.billing_address ?? null,
        deliveryAddress: r.delivery_address ?? null,
        gstin: r.gstin ?? null,
        linkedCrmLeadId: r.linked_crm_lead_id ?? null,
        linkedCrmQuotationId: r.linked_crm_quotation_id ?? null,
        updatedAt: r.updated_at,
      };
    });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === '42P01' || code === '42703') return null;
    throw err;
  }
}

export async function upsertConversationSalesContext(
  accountId: string,
  conversationId: string,
  patch: Partial<Omit<ConversationSalesContext, 'accountId' | 'conversationId' | 'updatedAt'>>
): Promise<void> {
  if (!accountId || !conversationId) return;
  try {
    await withTenantTransaction({ accountId }, async (client) => {
      await client.query(
        `INSERT INTO public.conversation_sales_context (
           account_id, conversation_id, selected_product_id, product_code, product_name,
           requested_quantity, unit, branch_preference, delivery_location,
           customer_name, company_name, email, alternative_phone,
           last_verified_stock_at, last_verified_price_at, stock_snapshot, pricing_snapshot,
           quotation_line_items, billing_address, delivery_address, gstin, linked_crm_lead_id, linked_crm_quotation_id, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9,
           $10, $11, $12, $13,
           $14, $15, $16::jsonb, $17::jsonb,
           COALESCE($18::jsonb, '[]'::jsonb), $19, $20, $21, $22, $23, NOW()
         )
         ON CONFLICT (account_id, conversation_id) DO UPDATE SET
           selected_product_id = COALESCE(EXCLUDED.selected_product_id, public.conversation_sales_context.selected_product_id),
           product_code = COALESCE(EXCLUDED.product_code, public.conversation_sales_context.product_code),
           product_name = COALESCE(EXCLUDED.product_name, public.conversation_sales_context.product_name),
           requested_quantity = COALESCE(EXCLUDED.requested_quantity, public.conversation_sales_context.requested_quantity),
           unit = COALESCE(EXCLUDED.unit, public.conversation_sales_context.unit),
           branch_preference = COALESCE(EXCLUDED.branch_preference, public.conversation_sales_context.branch_preference),
           delivery_location = COALESCE(EXCLUDED.delivery_location, public.conversation_sales_context.delivery_location),
           customer_name = COALESCE(EXCLUDED.customer_name, public.conversation_sales_context.customer_name),
           company_name = COALESCE(EXCLUDED.company_name, public.conversation_sales_context.company_name),
           email = COALESCE(EXCLUDED.email, public.conversation_sales_context.email),
           alternative_phone = COALESCE(EXCLUDED.alternative_phone, public.conversation_sales_context.alternative_phone),
           last_verified_stock_at = COALESCE(EXCLUDED.last_verified_stock_at, public.conversation_sales_context.last_verified_stock_at),
           last_verified_price_at = COALESCE(EXCLUDED.last_verified_price_at, public.conversation_sales_context.last_verified_price_at),
           stock_snapshot = COALESCE(EXCLUDED.stock_snapshot, public.conversation_sales_context.stock_snapshot),
           pricing_snapshot = COALESCE(EXCLUDED.pricing_snapshot, public.conversation_sales_context.pricing_snapshot),
           quotation_line_items = CASE WHEN $18::jsonb IS NOT NULL THEN $18::jsonb ELSE public.conversation_sales_context.quotation_line_items END,
           billing_address = COALESCE(EXCLUDED.billing_address, public.conversation_sales_context.billing_address),
           delivery_address = COALESCE(EXCLUDED.delivery_address, public.conversation_sales_context.delivery_address),
           gstin = COALESCE(EXCLUDED.gstin, public.conversation_sales_context.gstin),
           linked_crm_lead_id = COALESCE(EXCLUDED.linked_crm_lead_id, public.conversation_sales_context.linked_crm_lead_id),
           linked_crm_quotation_id = COALESCE(EXCLUDED.linked_crm_quotation_id, public.conversation_sales_context.linked_crm_quotation_id),
           updated_at = NOW()`,
        [
          accountId,
          conversationId,
          patch.selectedProductId ?? null,
          patch.productCode ?? null,
          patch.productName ?? null,
          patch.requestedQuantity ?? null,
          patch.unit ?? null,
          patch.branchPreference ?? null,
          patch.deliveryLocation ?? null,
          patch.customerName ?? null,
          patch.companyName ?? null,
          patch.email ?? null,
          patch.alternativePhone ?? null,
          patch.lastVerifiedStockAt ?? null,
          patch.lastVerifiedPriceAt ?? null,
          patch.stockSnapshot ? JSON.stringify(patch.stockSnapshot) : null,
          patch.pricingSnapshot ? JSON.stringify(patch.pricingSnapshot) : null,
          patch.quotationLineItems ? JSON.stringify(patch.quotationLineItems) : null,
          patch.billingAddress ?? null,
          patch.deliveryAddress ?? null,
          patch.gstin ?? null,
          patch.linkedCrmLeadId ?? null,
          patch.linkedCrmQuotationId ?? null,
        ]
      );
    });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === '42P01' || code === '42703') return;
    throw err;
  }
}

export function formatSalesContextForPrompt(ctx: ConversationSalesContext | null): string {
  if (!ctx) return '';
  const parts: string[] = [];
  if (ctx.productCode || ctx.productName) {
    parts.push(`Active product: ${ctx.productName ?? ''} (code: ${ctx.productCode ?? ctx.selectedProductId ?? 'unknown'})`);
  }
  if (ctx.requestedQuantity !== null) {
    parts.push(`Requested quantity: ${ctx.requestedQuantity}${ctx.unit ? ` ${ctx.unit}` : ''}`);
  }
  if (ctx.branchPreference) parts.push(`Branch preference: ${ctx.branchPreference}`);
  if (ctx.deliveryLocation) parts.push(`Delivery location: ${ctx.deliveryLocation}`);
  if (ctx.customerName || ctx.companyName) {
    parts.push(`Customer: ${[ctx.customerName, ctx.companyName].filter(Boolean).join(' / ')}`);
  }
  const now = Date.now();
  const stockStale =
    !ctx.lastVerifiedStockAt || now - new Date(ctx.lastVerifiedStockAt).getTime() > STALE_MS;
  const priceStale =
    !ctx.lastVerifiedPriceAt || now - new Date(ctx.lastVerifiedPriceAt).getTime() > STALE_MS;
  if (ctx.productCode && (stockStale || priceStale)) {
    parts.push('Note: Refresh stock/pricing via CRM tools if the customer asks about availability or total price.');
  }
  if (parts.length === 0) return '';
  return `\n\nStructured conversation sales memory (do not expose internal IDs unnecessarily):\n- ${parts.join('\n- ')}`;
}
