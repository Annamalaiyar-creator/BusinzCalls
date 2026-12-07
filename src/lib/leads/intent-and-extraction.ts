import type { ConversationSalesContext } from '@/lib/ai/sales-context';

export type CustomerIntent =
  | 'product_enquiry'
  | 'price_enquiry'
  | 'stock_enquiry'
  | 'quotation_request'
  | 'purchase_enquiry'
  | 'existing_order_followup'
  | 'technical_support'
  | 'complaint'
  | 'payment_enquiry'
  | 'general_enquiry'
  | 'spam_or_irrelevant';

export const QUALIFYING_SALES_INTENTS: CustomerIntent[] = [
  'product_enquiry',
  'price_enquiry',
  'stock_enquiry',
  'quotation_request',
  'purchase_enquiry',
];

export interface ExtractedLeadFields {
  customerName: string | null;
  companyName: string | null;
  whatsappPhone: string | null;
  alternativePhone: string | null;
  email: string | null;
  productRequirements: string | null;
  productSku: string | null;
  quantity: number | null;
  unit: string | null;
  deliveryLocation: string | null;
  requirementDescription: string | null;
  expectedPurchaseTimeline: string | null;
  enquirySource: string;
  leadPriority: 'low' | 'medium' | 'high';
  conversationReference: string;
  assignedEmployee: string | null;
  crmLeadId: string | null;
}

export function normalizePhoneDigits(raw: string | null | undefined): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

const GREETING_ONLY_RE =
  /^(?:hi+|hello+|hey+|good\s*(?:morning|afternoon|evening)|vanakkam|வணக்கம்|namaste|ok|okay|thanks?|thank\s*you|nandri|நன்றி)[!.\s]*$/i;

export function classifyCustomerIntent(message: string): CustomerIntent {
  const text = message.trim();
  if (!text || GREETING_ONLY_RE.test(text)) {
    return 'general_enquiry';
  }
  const lower = text.toLowerCase();

  if (/(?:win\s*prize|lottery|crypto\s*signal|unsubscribe|test\s*spam)/i.test(lower)) {
    return 'spam_or_irrelevant';
  }
  if (/(?:complaint|broken|damaged|not\s*working|defective|issue\s*with\s*order|பழுது|புகார்)/i.test(lower)) {
    return 'complaint';
  }
  if (/(?:payment|paid|utr|neft|rtgs|upi|invoice\s*paid|balance\s*due|பணம்|கட்டணம்)/i.test(lower)) {
    return 'payment_enquiry';
  }
  if (/(?:track|dispatch|lr\s*number|delivery\s*status|where\s*is\s*my\s*order|order\s*status|எப்ப\s*வரும்)/i.test(lower)) {
    return 'existing_order_followup';
  }
  if (/(?:install|wiring|manual|troubleshoot|technical\s*support|connect\s*how)/i.test(lower)) {
    return 'technical_support';
  }
  if (/(?:quotation|quote|proforma|pi\s*venum|send\s*quote|கொட்டேஷன்)/i.test(lower)) {
    return 'quotation_request';
  }
  if (/(?:buy|order|purchase|need\s+\d+|venum|want\s+\d+|supply|ஆர்டர்|வேணும்|வேண்டும்)/i.test(lower)) {
    return 'purchase_enquiry';
  }
  if (/(?:price|rate|cost|gst|discount|விலை|எவ்வளவு|enna\s*rate|rate\s*enna)/i.test(lower)) {
    return 'price_enquiry';
  }
  if (/(?:stock|available|availability|irukka|in\s*stock|branch|கையிருப்பு|இருக்கா)/i.test(lower)) {
    return 'stock_enquiry';
  }
  if (/(?:rail|clamp|panel|inverter|acdb|dcdb|cable|solar|product|catalog|item|மினி\s*ரெயில்)/i.test(lower)) {
    return 'product_enquiry';
  }
  return 'general_enquiry';
}

export function extractLeadFields(params: {
  conversationId: string;
  contactName?: string | null;
  contactPhone?: string | null;
  contactEmail?: string | null;
  enquirySource?: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  salesContext?: ConversationSalesContext | null;
}): ExtractedLeadFields {
  const userText = params.messages
    .filter((m) => m.role === 'user')
    .map((m) => m.content)
    .join('\n');

  const emailMatch = userText.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  const qtyMatch = userText.match(/(\d[\d,]*)\s*(pcs?|pieces?|nos?|units?)\b/i);
  const skuMatch = userText.match(/\b([A-Z]{2,}-[A-Z0-9-]+|AC\(\d+-\d+\)|FG-\d+)\b/);
  const locationMatch = userText.match(
    /\b(?:deliver(?:y|ed)?\s+(?:to|at|in)|at|in|from)\s+(Chennai|Coimbatore|Madurai|Trichy|Salem|Bangalore|Bengaluru|Hyderabad|Mumbai|Delhi|Pune|Erode|Tiruppur)\b/i
  );
  const companyMatch = userText.match(/(?:company(?:\s+name)?\s*(?:is|:)\s*)([A-Za-z0-9 &.,-]{2,60})/i);
  const timelineMatch = userText.match(/\b(urgent|today|tomorrow|this\s*week|next\s*week|this\s*month|immediate(?:ly)?)\b/i);

  const qty = qtyMatch
    ? parseInt(qtyMatch[1].replace(/,/g, ''), 10)
    : (params.salesContext?.requestedQuantity ?? null);
  const unit = qtyMatch?.[2] ?? params.salesContext?.unit ?? null;
  const sku = skuMatch?.[1] ?? params.salesContext?.productCode ?? null;
  const prodName = params.salesContext?.productName ?? null;
  const productReq =
    [prodName, sku ? `(${sku})` : null, qty ? `× ${qty}${unit ? ` ${unit}` : ''}` : null]
      .filter(Boolean)
      .join(' ')
      .trim() || null;

  const urgent = timelineMatch && /urgent|today|immediate/i.test(timelineMatch[1]);

  return {
    customerName: params.salesContext?.customerName ?? (params.contactName?.trim() || null),
    companyName: params.salesContext?.companyName ?? (companyMatch?.[1]?.trim() || null),
    whatsappPhone: params.contactPhone?.trim() || null,
    alternativePhone: params.salesContext?.alternativePhone ?? null,
    email: params.salesContext?.email ?? (emailMatch?.[0] || params.contactEmail?.trim() || null),
    productRequirements: productReq,
    productSku: sku,
    quantity: Number.isFinite(qty) ? qty : null,
    unit,
    deliveryLocation:
      params.salesContext?.deliveryLocation ??
      params.salesContext?.branchPreference ??
      (locationMatch?.[1] || null),
    requirementDescription: userText.slice(0, 500) || null,
    expectedPurchaseTimeline: timelineMatch?.[1] ?? null,
    enquirySource: params.enquirySource ?? 'BusinzCalls WhatsApp AI',
    leadPriority: urgent || (qty !== null && qty >= 500) ? 'high' : 'medium',
    conversationReference: params.conversationId,
    assignedEmployee: null,
    crmLeadId: null,
  };
}
