// ============================================================
// KareOps Connect (SDC Phase 3B) — WhatsApp Business app message echoes.
//
// With coexistence, a message the business sends from the WhatsApp
// Business app (or a linked device) reaches the customer directly; Meta
// then reports it on the `smb_message_echoes` webhook field:
//
//   entry[].id                       WABA id
//   changes[].field                  "smb_message_echoes"
//   value.metadata.phone_number_id   the business number
//   value.message_echoes[]           { from (business), to (customer phone,
//                                      may be absent), to_user_id (BSUID),
//                                      id (wamid), timestamp, type, text }
//   https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks/reference/smb_message_echoes
//
// An echo only RECORDS a message that already went out. It is stored as an
// outgoing (sender_type 'agent') row marked sdc_origin = 'business_app' and
// never: calls Meta, counts as a customer message (unread, 24-hour window,
// reopening), runs STOP/START, flows, automations or AI.
// Text only for now; media, edits and revokes are logged and skipped.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { applyPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync';
import { resolveInboundIdentity, hasUsableIdentity, type WaContactPayload, type WaIdentity } from '@/lib/whatsapp/wa-identity';
import { manualTestingMode, testPhoneDigits } from './testing-mode';
import { redactPortalTokens } from './redact';

export const ECHO_FIELD = 'smb_message_echoes';
export const BUSINESS_APP_ORIGIN = 'business_app';
const MAX_TEXT = 4096;

export interface MessageEcho {
  from?: string;
  to?: string;
  to_user_id?: string;
  to_parent_user_id?: string;
  id?: string;
  timestamp?: string | number;
  type?: string;
  text?: { body?: string };
}

export interface EchoChangeValue {
  metadata?: { phone_number_id?: string; display_phone_number?: string };
  contacts?: WaContactPayload[];
  message_echoes?: MessageEcho[];
}

export interface EchoConfigRow {
  id: string;
  account_id: string;
  user_id: string;
  waba_id: string | null;
  phone_number_id: string;
  /** Needed by the signing-app check; never logged or returned. */
  access_token: string;
  app_secret_binding?: string | null;
}

export interface EchoDeps {
  db: SupabaseClient;
  /** The signing Meta app is the app behind this account's token. */
  isSignedByAccountApp(config: EchoConfigRow): Promise<boolean>;
  findOrCreateContact(accountId: string, ownerUserId: string, identity: WaIdentity): Promise<{ contact: { id: string } } | null>;
  findOrCreateConversation(accountId: string, ownerUserId: string, contactId: string): Promise<{ conversation: { id: string } } | null>;
  env?: Record<string, string | undefined>;
}

export type EchoOutcome =
  | 'recorded'
  | 'duplicate'
  | 'unsupported_type'
  | 'not_test_recipient'
  | 'invalid'
  | 'no_contact'
  | 'schema_missing'
  | 'error';

const digits = (value: unknown) => String(value ?? '').replace(/\D/g, '');

function echoTimestamp(value: string | number | undefined): string | null {
  const seconds = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
}

/** The one account that owns this business number AND this WABA, or null. */
async function resolveEchoAccount(deps: EchoDeps, wabaId: string | undefined, phoneNumberId: string | undefined): Promise<EchoConfigRow | null> {
  if (!wabaId || !phoneNumberId) return null;
  const { data, error } = await deps.db
    .from('whatsapp_config')
    .select('id, account_id, user_id, waba_id, phone_number_id, access_token, app_secret_binding')
    .eq('phone_number_id', phoneNumberId);
  if (error || !data || data.length !== 1) {
    console.error(`[echo] phone_number_id matched ${data?.length ?? 0} configs; echoes skipped`);
    return null;
  }
  const config = data[0] as EchoConfigRow;
  if (config.waba_id !== wabaId) {
    console.error('[echo] WABA id does not match the configured WABA for this number; echoes skipped');
    return null;
  }
  return (await deps.isSignedByAccountApp(config)) ? config : null;
}

/**
 * Record the echoes in one `smb_message_echoes` change. Returns one outcome
 * per echo (for logs and tests). Never throws.
 */
export async function handleMessageEchoes(
  deps: EchoDeps,
  change: { wabaId: string | undefined; value: EchoChangeValue },
): Promise<EchoOutcome[]> {
  const echoes = Array.isArray(change.value?.message_echoes) ? change.value.message_echoes : [];
  if (echoes.length === 0) return [];
  try {
    const config = await resolveEchoAccount(deps, change.wabaId, change.value.metadata?.phone_number_id);
    if (!config) return echoes.map(() => 'invalid');
    const testing = manualTestingMode(deps.env);
    const business = digits(change.value.metadata?.display_phone_number);
    const outcomes: EchoOutcome[] = [];
    for (const echo of echoes) {
      outcomes.push(await recordEcho(deps, config, echo, change.value.contacts ?? [], { testing, business }));
    }
    return outcomes;
  } catch (err) {
    console.error('[echo] processing failed:', err instanceof Error ? err.message : 'unknown');
    return echoes.map(() => 'error');
  }
}

async function recordEcho(
  deps: EchoDeps,
  config: EchoConfigRow,
  echo: MessageEcho,
  contacts: WaContactPayload[],
  ctx: { testing: ReturnType<typeof manualTestingMode>; business: string },
): Promise<EchoOutcome> {
  // Never log text or numbers: ids and types only.
  if (!echo?.id || typeof echo.id !== 'string') return 'invalid';
  // The sender must be the business itself; otherwise this is not an echo.
  if (ctx.business && digits(echo.from) !== ctx.business) return 'invalid';
  if (echo.type !== 'text') {
    // media / edit / revoke / anything new: recorded nowhere, nothing downloaded.
    console.info('[echo] unsupported echo type skipped:', String(echo.type ?? 'unknown'), echo.id);
    return 'unsupported_type';
  }
  const body = typeof echo.text?.body === 'string' ? echo.text.body : '';
  const createdAt = echoTimestamp(echo.timestamp);
  if (!body.trim() || !createdAt) return 'invalid';

  // The customer is the RECIPIENT. A BSUID-only echo cannot be checked
  // against the testing allowlist, so testing mode skips it.
  if (ctx.testing.enabled) {
    const phone = echo.to ? testPhoneDigits(echo.to) : null;
    if (!phone || !ctx.testing.recipients.has(phone)) return 'not_test_recipient';
  }
  const payload = contacts.find((c) => (echo.to && digits(c.wa_id) === digits(echo.to)) || (echo.to_user_id && c.user_id === echo.to_user_id));
  const identity = resolveInboundIdentity(
    { from: echo.to, from_user_id: echo.to_user_id, from_parent_user_id: echo.to_parent_user_id },
    payload,
  );
  if (!hasUsableIdentity(identity)) return 'invalid';

  const contact = await deps.findOrCreateContact(config.account_id, config.user_id, identity);
  if (!contact) return 'no_contact';
  const conv = await deps.findOrCreateConversation(config.account_id, config.user_id, contact.contact.id);
  if (!conv) return 'no_contact';
  const conversationId = conv.conversation.id;
  // SDC Phase 6B.3A: a portal link pasted in the Business app is stored without its token.
  const text = redactPortalTokens(body.slice(0, MAX_TEXT));

  // Same idempotency boundary as inbound messages (migration 037 unique
  // (conversation_id, message_id)): a replayed or concurrent delivery
  // inserts nothing and returns no row.
  const { data: inserted, error } = await deps.db
    .from('messages')
    .upsert(
      {
        conversation_id: conversationId,
        sender_type: 'agent',
        sender_id: null,
        content_type: 'text',
        content_text: text,
        message_id: echo.id,
        // It left the phone; Meta has reported nothing further. Later
        // statuses advance it; none is invented here.
        status: 'sent',
        created_at: createdAt,
        sdc_origin: BUSINESS_APP_ORIGIN,
      },
      { onConflict: 'conversation_id,message_id', ignoreDuplicates: true },
    )
    .select('id');
  if (error) {
    const missing = error.code === 'PGRST204' || error.code === '42703';
    console.error(missing ? '[echo] messages.sdc_origin is missing: apply supabase/sdc/sdc_005_message_origin.sql' : '[echo] insert failed:', error.code ?? 'unknown');
    return missing ? 'schema_missing' : 'error';
  }
  if (!inserted || inserted.length === 0) return 'duplicate';

  // A status that arrived before this echo was parked; apply it now.
  await applyPendingMessageStatuses(deps.db, config.account_id, echo.id);

  // Conversation preview: only moves forward in time, so an older echo
  // arriving late never replaces a newer last message. Unread count,
  // status and the customer window (last_inbound_at) are not touched.
  const { error: convError } = await deps.db
    .from('conversations')
    .update({ last_message_text: text, last_message_at: createdAt, updated_at: new Date().toISOString() })
    .eq('id', conversationId)
    .eq('account_id', config.account_id)
    .or(`last_message_at.is.null,last_message_at.lt."${createdAt}"`);
  if (convError) console.error('[echo] conversation preview update failed:', convError.code ?? 'unknown');

  return 'recorded';
}
