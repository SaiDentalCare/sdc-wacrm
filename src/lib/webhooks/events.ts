// ============================================================
// Outbound webhook event vocabulary — pure, no I/O.
//
// An endpoint subscribes to one or more of these. Adding an event is
// one entry here plus a `dispatchWebhookEvent` call at the source of
// the event (the DB stores subscriptions as a free `text[]`, so no
// migration is needed — same model as API scopes).
// ============================================================

export const WEBHOOK_EVENTS = [
  'message.received', // an inbound WhatsApp message landed
  'message.status_updated', // a sent message advanced (sent/delivered/read)
  'conversation.created', // a new conversation was opened for a contact
  // KareOps Connect (SDC W7): STOP/START keyword consent changes.
  'contact.opted_out', // a contact sent STOP (or another opt-out keyword)
  'contact.opted_in', // a contact sent START (or another opt-in keyword)
  // KareOps Connect (SDC Phase 5): status changes of messages sent through
  // the API with an Idempotency-Key only, so the dental server never
  // receives the inbox's own traffic.
  'sdc.message.status_updated',
  // KareOps Connect (SDC Phase 6A): a contact wrote to the clinic, so the
  // free customer service window (re)opened. Content-free: ids and the time
  // only, never the message. SDC Phase 6B.4 adds content-free welcome
  // hints (previous inbound time, message kind, keyword/staff flags).
  'sdc.contact.inbound',
] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** Human-readable descriptions (surfaced in docs / a future UI). */
export const WEBHOOK_EVENT_DESCRIPTIONS: Record<WebhookEvent, string> = {
  'message.received': 'An inbound message was received from a contact',
  'message.status_updated':
    'A message you sent changed delivery status (sent/delivered/read/failed)',
  'conversation.created': 'A new conversation was opened',
  'contact.opted_out': 'A contact opted out of WhatsApp messages (STOP)',
  'contact.opted_in': 'A contact opted back in to WhatsApp messages (START)',
  'sdc.message.status_updated':
    'A message sent through the API with an Idempotency-Key changed delivery status',
  'sdc.contact.inbound':
    'A contact sent a message (service window opened); ids and time only, no content',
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
