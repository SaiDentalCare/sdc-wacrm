// ============================================================
// KareOps Connect (SDC Phase 6B.4) — welcome automation safeguards.
//
// The dental server decides WHETHER a welcome is wanted (its Admin
// setting, templates, clinic hours) and queues at most one per contact
// per inactivity period. KareOps holds the FINAL safeguards and refuses
// a welcome send unless every one of them holds at the moment of send:
//
//   1. Deployment activation: BOTH the global automation lock
//      KAREOPS_AUTOMATED_MESSAGING=enabled AND the dedicated switch
//      KAREOPS_WELCOME_AUTOMATION=enabled. The dedicated switch is read only
//      here, so enabling welcomes never enables any other automation.
//      (Manual testing mode does not suspend welcomes: its recipient
//      allowlist still applies at send.) Unset / anything else: refused.
//   2. Text only (free-only), 1-1000 characters, whose only links are the
//      clinic's public portal entry (`/portal`, exactly once) and public
//      booking page (`/portal/book`, at most once) on an origin listed in
//      KAREOPS_WELCOME_LINK_ORIGINS. No other link, query, fragment or token.
//      The endpoint can therefore never send arbitrary text or links.
//   3. The trigger is a genuine customer message in this contact's
//      conversation, received at most WELCOME_MAX_DELAY_MS ago, that is
//      not a STOP/START keyword and not an unsupported message.
//   4. The contact was inactive: no earlier customer message in the
//      conversation within INACTIVITY_MS before the trigger.
//   5. No staff handling: the conversation has no assigned agent and no
//      staff (non-welcome) reply within STAFF_ACTIVE_MS.
//   6. No welcome already sent for this conversation within COOLDOWN_MS,
//      and an ATOMIC guard: one row per (conversation, inactivity period) in
//      sdc_send_reservations under its existing unique constraint
//      (account_id, idempotency_key). Concurrent requests with different
//      Idempotency-Keys for the same period: exactly one claims it; the
//      others are refused `welcome_already_sent`. The same key may retry.
//   7. Then the shared send core: consent (opt-out), the manual-testing
//      recipient allowlist and the 23-hour free window.
//
// Welcome messages are recognised by their client reference
// (messages.sdc_client_reference), which the dental server sets to
// `sdcw:<clinic id>:<communication id>`. Nothing here stores message text
// or logs anything but codes.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { KareOpsPolicyError } from './policy';
import { parseConsentKeyword } from './consent';
import { automatedMessagingEnabled, hostedWelcomeAutomation } from './testing-mode';
import { isHostedDevelopment } from './environment';

export const WELCOME_REFERENCE = /^sdcw:[a-f0-9]{24}:[a-f0-9]{24}$/;
export const WELCOME_REFERENCE_PREFIX = 'sdcw:';
/** Inactivity that makes a contact's next message eligible. */
export const INACTIVITY_MS = 24 * 60 * 60 * 1000;
/** At most one welcome per conversation in this period. */
export const COOLDOWN_MS = 24 * 60 * 60 * 1000;
/** A staff reply within this period means staff are handling the chat. */
export const STAFF_ACTIVE_MS = 24 * 60 * 60 * 1000;
/** A welcome is sent promptly or not at all. */
export const WELCOME_MAX_DELAY_MS = 30 * 60 * 1000;
/** Inbound message kinds that can trigger a welcome. */
export const WELCOME_TRIGGER_TYPES = new Set([
  'text', 'image', 'document', 'audio', 'video', 'location', 'interactive',
]);

export type WelcomeRefusalCode =
  | 'welcome_disabled'
  | 'welcome_not_eligible'
  | 'welcome_staff_handling'
  | 'welcome_already_sent'
  | 'welcome_stale'
  | 'welcome_unverifiable'
  | 'welcome_text_not_allowed';

export const WELCOME_MESSAGES: Record<WelcomeRefusalCode, string> = {
  welcome_disabled:
    'Welcome messages are not enabled on this KareOps deployment (both KAREOPS_AUTOMATED_MESSAGING and KAREOPS_WELCOME_AUTOMATION must be "enabled"). Nothing was sent.',
  welcome_not_eligible:
    'This message does not qualify for a welcome (not the first message after 24 hours of inactivity, a STOP/START keyword or an unsupported message). Nothing was sent.',
  welcome_staff_handling:
    'Staff are handling this conversation, so no welcome is sent. Nothing was sent.',
  welcome_already_sent:
    'A welcome was already sent to this conversation in the last 24 hours. Nothing was sent.',
  welcome_stale:
    'The message that would have triggered this welcome is too old. Nothing was sent.',
  welcome_unverifiable:
    'The welcome conditions could not be verified. Nothing was sent.',
  welcome_text_not_allowed:
    'A welcome may contain only the clinic\'s public portal and booking links on an allowed origin (KAREOPS_WELCOME_LINK_ORIGINS). Nothing was sent.',
};

export function welcomeRefusal(code: WelcomeRefusalCode): KareOpsPolicyError {
  // A 403 refusal: definite (nothing sent), never retried as-is.
  return new KareOpsPolicyError(code, WELCOME_MESSAGES[code]);
}

export function welcomeAutomationEnabled(env: Record<string, string | undefined> = process.env): boolean {
  // SDC 9C: on hosted development the global lock is always off; the dedicated hosted switch
  // (SDC_WELCOME_AUTOMATION) admits only the acceptance sender, which the send core pins.
  if (isHostedDevelopment(env)) return hostedWelcomeAutomation(env);
  return automatedMessagingEnabled(env)
    && String(env.KAREOPS_WELCOME_AUTOMATION ?? '').trim().toLowerCase() === 'enabled';
}

/** KAREOPS_WELCOME_LINK_ORIGINS: comma-separated https origins (http only for localhost). */
export function welcomeLinkOrigins(env: Record<string, string | undefined> = process.env): Set<string> {
  const out = new Set<string>();
  for (const raw of String(env.KAREOPS_WELCOME_LINK_ORIGINS ?? '').split(',')) {
    try {
      const url = new URL(raw.trim());
      const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
      if ((url.protocol === 'https:' || (local && url.protocol === 'http:')) && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password) out.add(url.origin);
    } catch { /* ignored: not an origin */ }
  }
  return out;
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"']+/gi;
const LINKISH = /(https?:|www\.|\b[a-z0-9-]+\.(com|in|org|net|app|link|ly|io|co|me|info|biz)\b|\/\/)/i;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const WELCOME_PATHS = new Set(['/portal', '/portal/book']);

/**
 * Whether `text` may be sent as a welcome: its only links are exactly one
 * `/portal` and at most one `/portal/book` on an allowed origin, nothing
 * else link-like, no control characters. Pure.
 */
export function welcomeTextAllowed(text: string, env: Record<string, string | undefined> = process.env): boolean {
  if (!text || text.length > 1000 || CONTROL.test(text)) return false;
  const origins = welcomeLinkOrigins(env);
  if (!origins.size) return false;
  const counts: Record<string, number> = { '/portal': 0, '/portal/book': 0 };
  for (const match of text.match(URL_IN_TEXT) ?? []) {
    // Trailing sentence punctuation is not part of the link.
    const raw = match.replace(/[.,;:!?)\]]+$/, '');
    let url: URL;
    try { url = new URL(raw); } catch { return false; }
    if (url.href.replace(/\/$/, '') !== `${url.origin}${url.pathname}`.replace(/\/$/, '')) return false;
    if (!origins.has(url.origin) || !WELCOME_PATHS.has(url.pathname) || url.search || url.hash || url.username || url.password) return false;
    counts[url.pathname] += 1;
  }
  if (counts['/portal'] !== 1 || counts['/portal/book'] > 1) return false;
  return !LINKISH.test(text.replace(URL_IN_TEXT, ' '));
}

/**
 * The atomic per-period guard (see 6. above). `anchor` identifies the
 * inactivity period: the previous customer message time, or 'none'.
 * Returns 'claimed' (this key owns the period, now or on a retry),
 * 'taken' (another key already owns it) or 'unavailable'.
 */
export async function claimWelcomePeriod(
  db: SupabaseClient,
  args: { accountId: string; conversationId: string; anchor: string; callerKey: string },
): Promise<'claimed' | 'taken' | 'unavailable'> {
  const guardKey = `sdcw-guard:${args.conversationId}:${args.anchor}`.slice(0, 200);
  const { error } = await db
    .from('sdc_send_reservations')
    .insert({
      account_id: args.accountId,
      idempotency_key: guardKey,
      // The owning request's Idempotency-Key, so the same request may retry.
      request_hash: args.callerKey,
      status: 'sent',
      conversation_id: args.conversationId,
      error_code: 'welcome_guard',
    });
  if (!error) return 'claimed';
  if (error.code !== '23505') return 'unavailable';
  const { data, error: readError } = await db
    .from('sdc_send_reservations')
    .select('request_hash')
    .eq('account_id', args.accountId)
    .eq('idempotency_key', guardKey)
    .maybeSingle();
  if (readError || !data) return 'unavailable';
  return (data as Row).request_hash === args.callerKey ? 'claimed' : 'taken';
}

export function isWelcomeReference(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(WELCOME_REFERENCE_PREFIX);
}

/** Pure: whether `previousInboundAt` leaves `inboundAt` after enough inactivity. */
export function inactiveLongEnough(previousInboundAt: string | null | undefined, inboundAt: string): boolean {
  if (!previousInboundAt) return true;
  const previous = Date.parse(previousInboundAt);
  const current = Date.parse(inboundAt);
  if (!Number.isFinite(previous) || !Number.isFinite(current)) return false;
  return current - previous >= INACTIVITY_MS;
}

type Row = Record<string, unknown>;

/**
 * The newest genuine customer message in the conversation strictly before
 * `before`, other than `excludeMessageId`. One indexed read. Returns
 * undefined (not null) when the read failed, so callers fail closed.
 */
export async function previousInboundAt(
  db: SupabaseClient,
  conversationId: string,
  before: string,
  excludeMessageId: string,
): Promise<string | null | undefined> {
  const { data, error } = await db
    .from('messages')
    .select('created_at, message_id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .lt('created_at', before)
    .neq('message_id', excludeMessageId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) return undefined;
  const row = data as Row | null;
  return typeof row?.created_at === 'string' ? row.created_at : null;
}

/**
 * Whether staff are handling the conversation: an assigned agent, or a
 * staff (agent, non-welcome) reply within STAFF_ACTIVE_MS of `now`.
 * Undefined when it could not be read.
 */
export async function staffHandling(
  db: SupabaseClient,
  conversation: { id: string; assigned_agent_id?: string | null },
  now: number = Date.now(),
): Promise<boolean | undefined> {
  if (conversation.assigned_agent_id) return true;
  const since = new Date(now - STAFF_ACTIVE_MS).toISOString();
  const { data, error } = await db
    .from('messages')
    .select('sdc_client_reference, status')
    .eq('conversation_id', conversation.id)
    .eq('sender_type', 'agent')
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) return undefined;
  const rows = (data as Row[] | null) ?? [];
  return rows.some((row) => row.status !== 'failed' && !isWelcomeReference(row.sdc_client_reference));
}

/** Whether a welcome was stored for the conversation within COOLDOWN_MS. */
export async function recentWelcome(
  db: SupabaseClient,
  conversationId: string,
  now: number = Date.now(),
): Promise<boolean | undefined> {
  const since = new Date(now - COOLDOWN_MS).toISOString();
  const { data, error } = await db
    .from('messages')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'agent')
    .like('sdc_client_reference', `${WELCOME_REFERENCE_PREFIX}%`)
    .gte('created_at', since)
    .limit(1);
  if (error) return undefined;
  return ((data as Row[] | null) ?? []).length > 0;
}

export interface WelcomeRequest {
  accountId: string;
  contactId: string;
  conversationId: string;
  triggerMessageId: string;
  /** The caller's Idempotency-Key; owns the period guard. */
  callerKey: string;
}

/**
 * Every welcome-specific safeguard (1, 3-6 above). Throws a definite
 * refusal (nothing sent) or returns the verified conversation. The send
 * core then applies consent, testing mode and the free window.
 */
export async function assertWelcomeAllowed(
  db: SupabaseClient,
  req: WelcomeRequest,
  options: { env?: Record<string, string | undefined>; now?: number } = {},
): Promise<{ conversationId: string }> {
  const now = options.now ?? Date.now();
  if (!welcomeAutomationEnabled(options.env)) throw welcomeRefusal('welcome_disabled');

  const { data: conv, error: convError } = await db
    .from('conversations')
    .select('id, contact_id, account_id, assigned_agent_id')
    .eq('id', req.conversationId)
    .eq('account_id', req.accountId)
    .maybeSingle();
  if (convError) throw welcomeRefusal('welcome_unverifiable');
  const conversation = conv as Row | null;
  if (!conversation || conversation.contact_id !== req.contactId) throw welcomeRefusal('welcome_not_eligible');

  const { data: trig, error: trigError } = await db
    .from('messages')
    .select('id, message_id, created_at, content_type, content_text, error_code, sender_type')
    .eq('conversation_id', req.conversationId)
    .eq('message_id', req.triggerMessageId)
    .maybeSingle();
  if (trigError) throw welcomeRefusal('welcome_unverifiable');
  const trigger = trig as Row | null;
  if (!trigger || trigger.sender_type !== 'customer' || typeof trigger.created_at !== 'string') {
    throw welcomeRefusal('welcome_not_eligible');
  }
  const triggerAt = Date.parse(trigger.created_at);
  if (!Number.isFinite(triggerAt) || triggerAt > now + 5 * 60 * 1000) throw welcomeRefusal('welcome_not_eligible');
  if (now - triggerAt > WELCOME_MAX_DELAY_MS) throw welcomeRefusal('welcome_stale');
  if (trigger.error_code != null || !WELCOME_TRIGGER_TYPES.has(String(trigger.content_type))) {
    throw welcomeRefusal('welcome_not_eligible');
  }
  if (parseConsentKeyword(typeof trigger.content_text === 'string' ? trigger.content_text : null)) {
    throw welcomeRefusal('welcome_not_eligible');
  }

  const previous = await previousInboundAt(db, req.conversationId, trigger.created_at, req.triggerMessageId);
  if (previous === undefined) throw welcomeRefusal('welcome_unverifiable');
  if (!inactiveLongEnough(previous, trigger.created_at)) throw welcomeRefusal('welcome_not_eligible');

  const staff = await staffHandling(db, { id: req.conversationId, assigned_agent_id: conversation.assigned_agent_id as string | null }, now);
  if (staff === undefined) throw welcomeRefusal('welcome_unverifiable');
  if (staff) throw welcomeRefusal('welcome_staff_handling');

  const sent = await recentWelcome(db, req.conversationId, now);
  if (sent === undefined) throw welcomeRefusal('welcome_unverifiable');
  if (sent) throw welcomeRefusal('welcome_already_sent');

  // Last: the atomic period guard (only once every other check passed).
  const guard = await claimWelcomePeriod(db, { accountId: req.accountId, conversationId: req.conversationId, anchor: previous ?? 'none', callerKey: req.callerKey });
  if (guard === 'unavailable') throw welcomeRefusal('welcome_unverifiable');
  if (guard === 'taken') throw welcomeRefusal('welcome_already_sent');

  return { conversationId: req.conversationId };
}

/**
 * The content-free welcome hints added to `sdc.contact.inbound`. Computed
 * from the previous genuine inbound message, read BEFORE this message is
 * counted (the message itself is excluded). Never throws: a failed read
 * reports `previous_inbound_at: null` with `previous_inbound_verified:
 * false`, which the dental server treats as not eligible.
 */
export async function inboundWelcomeHints(
  db: SupabaseClient,
  args: {
    conversation: { id: string; assigned_agent_id?: string | null };
    messageId: string;
    messageType: string;
    receivedAt: string;
    consentKeyword: boolean;
    unsupported: boolean;
  },
): Promise<Row> {
  try {
    const previous = await previousInboundAt(db, args.conversation.id, args.receivedAt, args.messageId);
    const verified = previous !== undefined;
    const candidate = verified
      && inactiveLongEnough(previous ?? null, args.receivedAt)
      && !args.consentKeyword
      && !args.unsupported
      && WELCOME_TRIGGER_TYPES.has(args.messageType);
    // The staff check costs a read; only made for a possible welcome.
    const staff = candidate ? await staffHandling(db, args.conversation) : null;
    return {
      whatsapp_message_id: args.messageId,
      message_type: args.messageType,
      previous_inbound_at: previous ?? null,
      previous_inbound_verified: verified,
      consent_keyword: args.consentKeyword,
      unsupported: args.unsupported,
      staff_handling: staff === null ? null : staff !== false,
    };
  } catch {
    return {
      whatsapp_message_id: args.messageId,
      message_type: args.messageType,
      previous_inbound_at: null,
      previous_inbound_verified: false,
      consent_keyword: args.consentKeyword,
      unsupported: args.unsupported,
      staff_handling: null,
    };
  }
}
