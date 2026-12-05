// ============================================================
// Outbound webhook event vocabulary — pure, no I/O.
//
// An endpoint subscribes to one or more of these. Adding an event is
// one entry here plus a `dispatchWebhookEvent` call at the source of
// the event (the DB stores subscriptions as a free `text[]`, so no
// migration is needed — same model as API scopes).
// ============================================================

export const WEBHOOK_EVENTS = [
  'message.received', // an inbound message landed
  'message.sent', // an outbound message was sent
  'message.status_updated', // a sent message advanced (sent/delivered/read/failed)
  'conversation.created', // a new conversation was opened for a contact
  'conversation.closed', // a conversation was closed
  'contact.created', // a new customer contact was created
  'customer.created', // a customer record was created
  'lead.created', // a new lead / deal was created
  'lead.updated', // an existing lead / deal was updated
  'quotation.requested', // a customer requested a quotation
  'quotation.created', // a quotation was created
  'invoice.updated', // an invoice status was updated
  'stock.updated', // inventory / stock level was updated
  'project.updated', // a project status was updated
  'customer.followup', // a customer follow-up was scheduled or triggered
  'ai.escalated', // AI escalated conversation to a human agent
] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** Human-readable descriptions (surfaced in docs / a future UI). */
export const WEBHOOK_EVENT_DESCRIPTIONS: Record<WebhookEvent, string> = {
  'message.received': 'An inbound message was received from a contact',
  'message.sent': 'An outbound message was sent to a contact',
  'message.status_updated':
    'A message you sent changed delivery status (sent/delivered/read/failed)',
  'conversation.created': 'A new conversation was opened',
  'conversation.closed': 'A conversation was closed',
  'contact.created': 'A new customer contact was created',
  'customer.created': 'A customer record was created',
  'lead.created': 'A new sales lead was created',
  'lead.updated': 'An existing sales lead was updated',
  'quotation.requested': 'A customer requested a quotation',
  'quotation.created': 'A quotation was created',
  'invoice.updated': 'An invoice status was updated',
  'stock.updated': 'Inventory or stock levels were updated',
  'project.updated': 'A project status was updated',
  'customer.followup': 'A customer follow-up was triggered',
  'ai.escalated': 'The AI assistant escalated a conversation to a human agent',
};

/** Type-narrow an unknown value into a valid `WebhookEvent`. */
export function isWebhookEvent(value: unknown): value is WebhookEvent {
  return (
    typeof value === 'string' &&
    (WEBHOOK_EVENTS as readonly string[]).includes(value)
  );
}

/**
 * Validate + de-duplicate a caller-supplied event list. Returns the
 * cleaned list, or `null` if any entry is unknown (callers turn that
 * into a 400). An empty list is rejected as `null` too — an endpoint
 * subscribed to nothing is almost certainly a mistake.
 */
export function normalizeEvents(input: unknown): WebhookEvent[] | null {
  if (!Array.isArray(input) || input.length === 0) return null;
  const out: WebhookEvent[] = [];
  for (const entry of input) {
    if (!isWebhookEvent(entry)) return null;
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}
