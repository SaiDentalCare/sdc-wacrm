// ============================================================
// KareOps Connect (SDC Phase 6A) — free-only messaging.
//
// While free-only mode is on (the default), the only message this
// deployment sends to a contact is a free-form TEXT message inside a
// verified customer service window, shortened by a one-hour safety margin
// (23 hours after the contact's last inbound message). Meta's service-message
// allowance is separate. Templates and other message types are refused BEFORE Meta
// is contacted:
//   - templates of any category (utility, marketing, authentication),
//     and so broadcasts and template automations;
//   - media, interactive messages, reactions and anything that is not text.
// Read receipts and typing indicators are not messages and still pass.
//
// It is a deployment switch, read from the server environment only. No
// route, account admin, API key or request can turn it off; changing it
// needs a redeploy:
//   KAREOPS_PAID_MESSAGING=enabled   lifts free-only (upstream behaviour)
//   unset / anything else            free-only (fail closed)
// There is no per-message override and no paid fallback.
//
// Enforcement points (each refuses on its own):
//   1. assertMessageAllowed (policy.ts): every send helper that knows the
//      message kind (inbox, public API, broadcasts, automations).
//   2. assertFreeServiceWindow: the shared send core, for text, reads the
//      conversation's newest inbound message (one indexed query).
//   3. assertFreeOnlySend: the Meta /messages chokepoint in meta-api.ts,
//      which every send helper goes through.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { KareOpsPolicyError } from './policy';
import { hostedAcceptanceMode } from './testing-mode';

/** Meta's customer service window. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Never send in the last hour of the window. */
export const SERVICE_WINDOW_MARGIN_MS = 60 * 60 * 1000;
/** The usable free window: 23 hours after the last inbound message. */
export const FREE_WINDOW_MS = SERVICE_WINDOW_MS - SERVICE_WINDOW_MARGIN_MS;

export function freeOnlyMode(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.SDC_ENV) || String(env.KAREOPS_PAID_MESSAGING ?? '').trim().toLowerCase() !== 'enabled';
}

export const FREE_ONLY_MESSAGES = {
  paid_message_blocked:
    'Free-only messaging: templates (utility, marketing or authentication) and broadcasts can be charged by WhatsApp, so they are not sent. Nothing was sent.',
  free_only_text_required:
    'Free-only messaging: only text messages are sent (no media, buttons, lists or reactions). Nothing was sent.',
  service_window_closed:
    'Free-only messaging: the contact has not messaged in the last 23 hours, so no free message can be sent. Nothing was sent.',
  service_window_unverified:
    'Free-only messaging: the customer service window could not be verified. Nothing was sent.',
} as const;

const refuse = (code: keyof typeof FREE_ONLY_MESSAGES) =>
  new KareOpsPolicyError(code, FREE_ONLY_MESSAGES[code]);

/** Message kinds allowed in free-only mode; null when allowed. */
export function freeOnlyRefusal(
  message: { messageType: string },
  env: Record<string, string | undefined> = process.env,
): KareOpsPolicyError | null {
  if (!freeOnlyMode(env)) return null;
  if (message.messageType === 'text') return null;
  return refuse(message.messageType === 'template' ? 'paid_message_blocked' : 'free_only_text_required');
}

/**
 * Last check before a request leaves for Meta's /messages endpoint.
 * Throws KareOpsPolicyError (nothing was sent) for anything but text.
 */
export function assertFreeOnlySend(
  body: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): void {
  if (!freeOnlyMode(env)) return;
  // Read receipt / typing indicator: acknowledges an inbound message.
  if (body.status === 'read' && body.type === undefined && body.to === undefined && body.recipient === undefined) return;
  if (body.type === 'text') return;
  throw refuse(body.type === 'template' ? 'paid_message_blocked' : 'free_only_text_required');
}

/** Pure: the free window after an inbound message at `lastInboundAt`. */
export function freeWindowState(
  lastInboundAt: string | null | undefined,
  now: number = Date.now(),
): { open: boolean; lastInboundAt: string | null; expiresAt: string | null } {
  const at = lastInboundAt ? Date.parse(lastInboundAt) : NaN;
  if (!Number.isFinite(at)) return { open: false, lastInboundAt: null, expiresAt: null };
  const expires = at + FREE_WINDOW_MS;
  // An inbound time far in the future is not trusted (clock skew guard).
  const open = expires > now && at <= now + 5 * 60 * 1000;
  return { open, lastInboundAt: new Date(at).toISOString(), expiresAt: new Date(expires).toISOString() };
}

/** Read the most recent stored customer message; an unavailable read refuses. */
export async function readLatestInboundAt(db: SupabaseClient, conversationId: string): Promise<string | null> {
  const { data, error } = await db
    .from('messages')
    .select('created_at')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw refuse('service_window_unverified');
  return data?.created_at ?? null;
}

/** Text needs a verified free window in the conversation being sent to. */
export function simulationInboundAt(env: Record<string, string | undefined> = process.env, now = Date.now()): string | null {
  if (hostedAcceptanceMode(env) !== 'simulation') throw refuse('service_window_unverified');
  if (env.KAREOPS_SIMULATION_WINDOW === 'unknown') throw refuse('service_window_unverified');
  return env.KAREOPS_SIMULATION_WINDOW === 'open' ? new Date(now - 60_000).toISOString() : null;
}

export async function assertFreeServiceWindow(
  db: SupabaseClient,
  conversationId: string,
  options: { env?: Record<string, string | undefined>; now?: number; simulate?: boolean } = {},
): Promise<void> {
  if (!freeOnlyMode(options.env)) return;
  const inbound = options.simulate ? simulationInboundAt(options.env, options.now) : await readLatestInboundAt(db, conversationId);
  if (!freeWindowState(inbound, options.now).open) throw refuse('service_window_closed');
}
