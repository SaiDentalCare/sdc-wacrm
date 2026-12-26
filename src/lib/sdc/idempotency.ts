// ============================================================
// KareOps Connect (SDC patch W1) — durable send idempotency for
// POST /api/v1/messages and the dashboard's POST /api/whatsapp/send
// (see dashboard-idempotency.ts for the dashboard adapter).
//
//   1. The Idempotency-Key is reserved in `sdc_send_reservations`
//      (status `sending`, with a lease) BEFORE anything reaches Meta. The
//      unique (account_id, idempotency_key) constraint is the concurrency
//      boundary: only the request that inserted the row may send.
//   2. A repeat of the key never sends again. It receives the stored
//      outcome: the original 201 (`sent`), the original error (`failed`),
//      409 `idempotency_in_progress` (`sending`) or 409 `outcome_unknown`.
//   3. Ambiguous outcomes (timeout, network error, Meta 5xx, unexpected
//      exception, expired lease) become `unknown`. They are never retried
//      automatically: GET /api/v1/message-reservations/{key} reconciles
//      against the stored message, and only an explicit, audited release
//      turns an `unknown` into a retryable `failed`.
//   4. `failed` means definitely not sent (validation, policy, consent,
//      Meta 4xx). The same key may be sent again; the row is re-claimed
//      atomically so two retries still cannot both send.
//
// Without the header either endpoint behaves exactly as upstream.
//
// The core (beginSend, executeReserved, describeReplay, reconcile,
// release) is response-shape agnostic; runReservedSend / replayResponse
// render the v1 envelope.
// ============================================================

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

import { ApiError, fail, ok } from '@/lib/api/v1/respond';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import { KareOpsPolicyError } from './policy';

export type ReservationStatus = 'sending' | 'sent' | 'failed' | 'unknown';

export interface SendReservation {
  id: string;
  account_id: string;
  idempotency_key: string;
  request_hash: string;
  status: ReservationStatus;
  lease_expires_at: string | null;
  attempt_count: number;
  conversation_id: string | null;
  contact_id: string | null;
  message_id: string | null;
  whatsapp_message_id: string | null;
  contact_created: boolean | null;
  error_code: string | null;
  error_status: number | null;
  error_message: string | null;
  released_at: string | null;
  created_at: string;
  updated_at: string;
}

const COLUMNS =
  'id, account_id, idempotency_key, request_hash, status, lease_expires_at, attempt_count, conversation_id, contact_id, message_id, whatsapp_message_id, contact_created, error_code, error_status, error_message, released_at, created_at, updated_at';

const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,200}$/;
const RETENTION_DAYS = 30;

export function leaseMs(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.KAREOPS_SEND_LEASE_MS);
  return Number.isFinite(raw) && raw >= 30_000 && raw <= 900_000 ? raw : 300_000;
}

/** Null when absent. Throws 400 when present but malformed. */
export function parseIdempotencyKey(raw: string | null): string | null {
  if (raw === null) return null;
  const key = raw.trim();
  if (!KEY_PATTERN.test(key)) {
    throw new ApiError(
      'bad_request',
      'Idempotency-Key must be 8-200 characters of letters, digits, ".", "_", ":" or "-"',
      400,
    );
  }
  return key;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/**
 * Hash of everything that determines what is sent. The same key with a
 * different payload is refused (422) rather than silently replayed.
 */
export function hashSendRequest(body: Record<string, unknown>): string {
  return hashMaterial({
    ...(body.acceptance_mode ? { acceptance_mode: body.acceptance_mode } : {}),
    ...(body.purpose ? { purpose: body.purpose } : {}),
    to: typeof body.to === 'string' ? body.to.replace(/\D/g, '') : null,
    type: typeof body.type === 'string' ? body.type : 'text',
    text: body.text ?? null,
    media_url: body.media_url ?? null,
    filename: body.filename ?? null,
    template: body.template ?? null,
    interactive_payload: body.interactive_payload ?? null,
    reply_to_message_id: body.reply_to_message_id ?? null,
  });
}

/** sha256 of the canonical JSON of `material` (key order independent). */
export function hashMaterial(material: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(canonical(material))).digest('hex');
}

/**
 * WhatsApp's identifiers for a refused send (SDC Phase 4B): numeric code and
 * subcode and the fbtrace_id Meta support asks for. Identifiers only, so a
 * caller can diagnose a refusal without Meta's message text.
 */
export interface MetaErrorDetail {
  code: number | null;
  subcode: number | null;
  fbtrace_id: string | null;
}

const TRACE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function metaErrorDetail(err: MetaApiError): MetaErrorDetail {
  return {
    code: Number.isInteger(err.code) ? err.code : null,
    subcode: Number.isInteger(err.subcode) ? err.subcode : null,
    fbtrace_id: err.fbtraceId && TRACE_ID.test(err.fbtraceId) ? err.fbtraceId : null,
  };
}

/** `[meta_code=131030 meta_subcode=- fbtrace_id=Abc]`: kept in the reservation's error_message for diagnosis. */
export function metaSuffix(meta: MetaErrorDetail): string {
  return `[meta_code=${meta.code ?? '-'} meta_subcode=${meta.subcode ?? '-'} fbtrace_id=${meta.fbtrace_id ?? '-'}]`;
}

export type SendOutcome =
  | { outcome: 'failed'; code: string; status: number; message: string; meta?: MetaErrorDetail }
  | { outcome: 'unknown'; code: string; message: string }
  | { outcome: 'sent_unpersisted'; whatsappMessageId: string; code: string; status: number; message: string };

/**
 * Was the message definitely not sent, possibly sent, or sent but not
 * stored? Only a Meta 4xx is a definite rejection; anything that may have
 * reached Meta without a definite answer is `unknown`.
 */
export function classifySendError(err: unknown): SendOutcome {
  if (err instanceof KareOpsPolicyError) {
    return { outcome: 'failed', code: err.code, status: err.status, message: err.message };
  }
  if (err instanceof SendMessageError) {
    if (err.code === 'db_error' && err.whatsappMessageId) {
      return {
        outcome: 'sent_unpersisted',
        whatsappMessageId: err.whatsappMessageId,
        code: err.code,
        status: err.status,
        message: 'Meta accepted the message but it could not be stored.',
      };
    }
    if (err.code === 'meta_error') {
      const cause = err.cause;
      if (cause instanceof MetaApiError && cause.httpStatus >= 400 && cause.httpStatus < 500) {
        return { outcome: 'failed', code: err.code, status: err.status, message: err.message, meta: metaErrorDetail(cause) };
      }
      return { outcome: 'unknown', code: 'outcome_unknown', message: 'Meta did not give a definite answer.' };
    }
    if (err.code === 'db_error') {
      return { outcome: 'unknown', code: 'outcome_unknown', message: 'The send result could not be stored.' };
    }
    // Every other SendMessageError is thrown before Meta is called.
    return { outcome: 'failed', code: err.code, status: err.status, message: err.message };
  }
  if (err instanceof ApiError && err.status < 500) {
    return { outcome: 'failed', code: err.code, status: err.status, message: err.message };
  }
  return { outcome: 'unknown', code: 'outcome_unknown', message: 'The send was interrupted.' };
}

export const UNKNOWN_MESSAGE =
  'The outcome of this send is unknown. It will not be retried automatically. Check GET /api/v1/message-reservations/{key}; release it only after confirming the message was not delivered.';

function replayHeaders(): Record<string, string> {
  return { 'Idempotent-Replayed': 'true' };
}

export function sentBody(r: SendReservation): SentResult {
  return {
    message_id: r.message_id,
    whatsapp_message_id: r.whatsapp_message_id,
    conversation_id: r.conversation_id,
    contact_id: r.contact_id,
    contact_created: r.contact_created ?? false,
  };
}

/** What a request that found an existing reservation must answer. */
export type Replay =
  | { kind: 'sent'; result: SentResult; headers: Record<string, string> }
  | { kind: 'error'; code: string; message: string; status: number; headers: Record<string, string> };

// A request that finds the key still `sending` is told to come back soon,
// not after the whole lease: the owner normally settles within seconds.
const IN_PROGRESS_RETRY_AFTER_S = 2;

export function describeReplay(r: SendReservation): Replay {
  switch (r.status) {
    case 'sent':
      return { kind: 'sent', result: sentBody(r), headers: replayHeaders() };
    case 'failed':
      return {
        kind: 'error',
        code: r.error_code ?? 'failed',
        message: r.error_message ?? 'The message was not sent.',
        status: r.error_status ?? 400,
        headers: replayHeaders(),
      };
    case 'sending':
      return {
        kind: 'error',
        code: 'idempotency_in_progress',
        message: 'A request with this Idempotency-Key is still being processed.',
        status: 409,
        headers: { 'Retry-After': String(IN_PROGRESS_RETRY_AFTER_S) },
      };
    default:
      return { kind: 'error', code: 'outcome_unknown', message: UNKNOWN_MESSAGE, status: 409, headers: replayHeaders() };
  }
}

/** v1 response for a request that found an existing reservation. */
export function replayResponse(r: SendReservation): NextResponse {
  const replay = describeReplay(r);
  if (replay.kind === 'sent') {
    const res = ok(replay.result, 201);
    for (const [k, v] of Object.entries(replay.headers)) res.headers.set(k, v);
    return res;
  }
  return fail(replay.code, replay.message, replay.status, replay.headers);
}

async function loadReservation(db: SupabaseClient, accountId: string, key: string): Promise<SendReservation | null> {
  const { data, error } = await db
    .from('sdc_send_reservations')
    .select(COLUMNS)
    .eq('account_id', accountId)
    .eq('idempotency_key', key)
    .maybeSingle();
  if (error) throw new ApiError('unavailable', 'Idempotency store unavailable. Nothing was sent.', 503);
  return (data as SendReservation | null) ?? null;
}

export { loadReservation };

/** `sending` past its lease becomes `unknown`; it is never resent. */
async function expireLease(db: SupabaseClient, r: SendReservation, now = Date.now()): Promise<SendReservation> {
  if (r.status !== 'sending' || !r.lease_expires_at || Date.parse(r.lease_expires_at) > now) return r;
  const { data } = await db
    .from('sdc_send_reservations')
    .update({ status: 'unknown', error_code: 'lease_expired', error_message: 'The sending request stopped before recording an outcome.', updated_at: new Date(now).toISOString() })
    .eq('id', r.id)
    .eq('status', 'sending')
    .eq('attempt_count', r.attempt_count)
    .lt('lease_expires_at', new Date(now).toISOString())
    .select(COLUMNS)
    .maybeSingle();
  return (data as SendReservation | null) ?? (await loadReservation(db, r.account_id, r.idempotency_key)) ?? r;
}

export type BeginResult =
  | { kind: 'claimed'; reservation: SendReservation }
  | { kind: 'replay'; response: NextResponse };

export type ClaimResult =
  | { kind: 'claimed'; reservation: SendReservation }
  | { kind: 'replay'; replay: Replay };

/** v1 adapter over claimSend. */
export async function beginSend(
  db: SupabaseClient,
  accountId: string,
  key: string,
  requestHash: string,
): Promise<BeginResult> {
  const claim = await claimSend(db, accountId, key, requestHash);
  if (claim.kind === 'claimed') return claim;
  const { replay } = claim;
  if (replay.kind === 'sent') {
    const res = ok(replay.result, 201);
    for (const [k, v] of Object.entries(replay.headers)) res.headers.set(k, v);
    return { kind: 'replay', response: res };
  }
  return { kind: 'replay', response: fail(replay.code, replay.message, replay.status, replay.headers) };
}

/**
 * Reserve the key (or re-claim a definitively failed one). Returns either
 * ownership of the send or the stored outcome to give without sending.
 * The account id must come from the server-side auth context.
 */
export async function claimSend(
  db: SupabaseClient,
  accountId: string,
  key: string,
  requestHash: string,
): Promise<ClaimResult> {
  const now = Date.now();
  const lease = new Date(now + leaseMs()).toISOString();

  if (Math.random() < 0.02) {
    // Opportunistic retention cleanup; failure is irrelevant to this send.
    const cutoff = new Date(now - RETENTION_DAYS * 86_400_000).toISOString();
    void db.from('sdc_send_reservations').delete().lt('created_at', cutoff).in('status', ['sent', 'failed']).then(() => undefined);
  }

  const { data: inserted, error } = await db
    .from('sdc_send_reservations')
    .insert({ account_id: accountId, idempotency_key: key, request_hash: requestHash, status: 'sending', lease_expires_at: lease })
    .select(COLUMNS)
    .maybeSingle();

  if (!error && inserted) return { kind: 'claimed', reservation: inserted as SendReservation };
  if (error && error.code !== '23505') {
    throw new ApiError('unavailable', 'Idempotency store unavailable. Nothing was sent.', 503);
  }

  let existing = await loadReservation(db, accountId, key);
  if (!existing) throw new ApiError('unavailable', 'Idempotency store unavailable. Nothing was sent.', 503);
  if (existing.request_hash !== requestHash) {
    return {
      kind: 'replay',
      replay: {
        kind: 'error',
        code: 'idempotency_key_reused',
        message: 'This Idempotency-Key was already used with a different request.',
        status: 422,
        headers: {},
      },
    };
  }

  existing = await expireLease(db, existing, now);

  if (existing.status === 'failed') {
    // Definitely not sent before: one retry may claim it again.
    const { data: reclaimed } = await db
      .from('sdc_send_reservations')
      .update({
        status: 'sending',
        lease_expires_at: lease,
        attempt_count: existing.attempt_count + 1,
        error_code: null,
        error_status: null,
        error_message: null,
        updated_at: new Date(now).toISOString(),
      })
      .eq('id', existing.id)
      .eq('status', 'failed')
      .eq('attempt_count', existing.attempt_count)
      .select(COLUMNS)
      .maybeSingle();
    if (reclaimed) return { kind: 'claimed', reservation: reclaimed as SendReservation };
    existing = (await loadReservation(db, accountId, key)) ?? existing;
  }

  return { kind: 'replay', replay: describeReplay(existing) };
}

type Patch = Partial<Omit<SendReservation, 'id' | 'account_id' | 'idempotency_key' | 'request_hash' | 'created_at'>>;

/**
 * Record the outcome. Guarded by attempt_count so a request whose lease
 * expired and was re-claimed by another attempt cannot overwrite it. A
 * definite outcome may also settle a row that expired to `unknown`.
 */
async function settle(db: SupabaseClient, r: SendReservation, patch: Patch): Promise<void> {
  const { error } = await db
    .from('sdc_send_reservations')
    .update({ ...patch, lease_expires_at: null, updated_at: new Date().toISOString() })
    .eq('id', r.id)
    .eq('attempt_count', r.attempt_count)
    .in('status', ['sending', 'unknown']);
  if (error) console.error('[kareops] reservation outcome not recorded:', error.code ?? 'unknown');
}

export interface SendTracking {
  conversationId?: string | null;
  contactId?: string | null;
  contactCreated?: boolean;
}

export interface SentResult {
  message_id: string | null;
  whatsapp_message_id: string | null;
  conversation_id: string | null;
  contact_id: string | null;
  contact_created: boolean;
  /** SDC 9B.2: controlled live sender only; replays read it from GET /api/v1/message-reservations/{key}. */
  sender_budget?: import('./sender-budget').SenderBudgetView;
}

export type ReservedOutcome =
  | { kind: 'sent'; result: SentResult }
  | { kind: 'sent_unpersisted'; code: string; status: number; message: string }
  | { kind: 'failed'; code: string; status: number; message: string; meta?: MetaErrorDetail }
  | { kind: 'unknown' };

/** v1 adapter over executeReserved. */
export async function runReservedSend(
  db: SupabaseClient,
  reservation: SendReservation,
  perform: (track: (t: SendTracking) => void) => Promise<SentResult>,
): Promise<NextResponse> {
  const outcome = await executeReserved(db, reservation, perform);
  switch (outcome.kind) {
    case 'sent':
      return ok(outcome.result, 201);
    case 'unknown':
      return fail('outcome_unknown', UNKNOWN_MESSAGE, 502);
    case 'failed':
      // SDC Phase 4B: a WhatsApp refusal carries Meta's identifiers (`error.meta`).
      if (outcome.meta) {
        return NextResponse.json(
          { error: { code: outcome.code, message: outcome.message, meta: outcome.meta } },
          { status: outcome.status },
        );
      }
      return fail(outcome.code, outcome.message, outcome.status);
    default:
      return fail(outcome.code, outcome.message, outcome.status);
  }
}

/**
 * Run the send under a claimed reservation and record its outcome. Never
 * throws for a send failure. `perform` receives a tracker so the
 * conversation is recorded even when the send itself fails.
 */
export async function executeReserved(
  db: SupabaseClient,
  reservation: SendReservation,
  perform: (track: (t: SendTracking) => void) => Promise<SentResult>,
): Promise<ReservedOutcome> {
  const tracked: SendTracking = {};
  const track = (t: SendTracking) => Object.assign(tracked, t);
  const context = () => ({
    conversation_id: tracked.conversationId ?? reservation.conversation_id,
    contact_id: tracked.contactId ?? reservation.contact_id,
    contact_created: tracked.contactCreated ?? reservation.contact_created,
  });

  try {
    const result = await perform(track);
    await settle(db, reservation, {
      status: 'sent',
      conversation_id: result.conversation_id,
      contact_id: result.contact_id,
      contact_created: result.contact_created,
      message_id: result.message_id,
      whatsapp_message_id: result.whatsapp_message_id,
    });
    return { kind: 'sent', result };
  } catch (err) {
    const outcome = classifySendError(err);
    if (outcome.outcome === 'sent_unpersisted') {
      await settle(db, reservation, { status: 'sent', ...context(), whatsapp_message_id: outcome.whatsappMessageId });
      return { kind: 'sent_unpersisted', code: outcome.code, status: outcome.status, message: outcome.message };
    }
    if (outcome.outcome === 'failed') {
      await settle(db, reservation, {
        status: 'failed',
        ...context(),
        error_code: outcome.code,
        error_status: outcome.status,
        error_message: outcome.meta ? `${outcome.message} ${metaSuffix(outcome.meta)}` : outcome.message,
      });
      return { kind: 'failed', code: outcome.code, status: outcome.status, message: outcome.message, ...(outcome.meta ? { meta: outcome.meta } : {}) };
    }
    console.error('[kareops] send outcome unknown; not retrying:', err instanceof Error ? err.name : 'unknown');
    await settle(db, reservation, { status: 'unknown', ...context(), error_code: outcome.code, error_message: outcome.message });
    return { kind: 'unknown' };
  }
}

/**
 * Settle a `sending` (lease expired) or `unknown` reservation from the
 * stored message linked by messages.sdc_client_reference. Never contacts
 * Meta and never sends.
 */
export async function reconcileReservation(db: SupabaseClient, r: SendReservation): Promise<SendReservation> {
  let current = await expireLease(db, r);
  if (current.status !== 'unknown' || !current.conversation_id) return current;

  const { data: message } = await db
    .from('messages')
    .select('id, message_id')
    .eq('conversation_id', current.conversation_id)
    .eq('sdc_client_reference', current.idempotency_key)
    .maybeSingle();
  const row = message as { id: string; message_id: string | null } | null;
  if (!row?.message_id) return current;

  const { data } = await db
    .from('sdc_send_reservations')
    .update({ status: 'sent', message_id: row.id, whatsapp_message_id: row.message_id, error_code: null, error_message: null, updated_at: new Date().toISOString() })
    .eq('id', current.id)
    .eq('status', 'unknown')
    .select(COLUMNS)
    .maybeSingle();
  current = (data as SendReservation | null) ?? current;
  return current;
}

/**
 * Staff decision after reconciliation: the message was confirmed NOT
 * delivered, so the key may be sent again. Only `unknown` rows can be
 * released, and the release is recorded.
 */
export async function releaseUnknown(db: SupabaseClient, r: SendReservation, apiKeyId: string | null): Promise<SendReservation | null> {
  const { data } = await db
    .from('sdc_send_reservations')
    .update({
      status: 'failed',
      error_code: 'released_unconfirmed',
      error_status: 409,
      error_message: 'Released after confirming the message was not delivered.',
      released_at: new Date().toISOString(),
      released_by_key_id: apiKeyId,
      updated_at: new Date().toISOString(),
    })
    .eq('id', r.id)
    .eq('status', 'unknown')
    .select(COLUMNS)
    .maybeSingle();
  return (data as SendReservation | null) ?? null;
}

/** Public, value-free view of a reservation. */
export function reservationView(r: SendReservation) {
  return {
    idempotency_key: r.idempotency_key,
    status: r.status,
    attempt_count: r.attempt_count,
    message_id: r.message_id,
    whatsapp_message_id: r.whatsapp_message_id,
    conversation_id: r.conversation_id,
    contact_id: r.contact_id,
    error_code: r.error_code,
    error_message: r.error_message,
    lease_expires_at: r.lease_expires_at,
    released_at: r.released_at,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

// ============================================================
// KareOps Connect (SDC Phase 6A) — void a key so it can never send.
//
// The dental server's Admin "not sent" resolution of an unknown outcome
// needs proof that no request with the key can still send. A `failed`
// reservation is not that proof: a delayed request with the same key and
// body re-claims it and sends. Voiding replaces the stored request hash
// with a value no real request can produce (a real hash is 64 hex
// characters), so every later request with the key is refused as
// `idempotency_key_reused` (422) before Meta is contacted. A key that was
// never reserved gets a voided row, so a late first request is refused too.
//
//   sending (lease running)  → in_progress, nothing changed
//   unknown                  → reconciled first; still unknown → not voidable
//   sent                     → already_sent (the message exists)
//   failed / not found       → voided
// ============================================================

export const VOID_REQUEST_HASH = 'voided';
export const VOID_ERROR_CODE = 'voided';

export type VoidResult =
  | { kind: 'voided'; reservation: SendReservation; created: boolean }
  | { kind: 'already_sent'; reservation: SendReservation }
  | { kind: 'in_progress'; reservation: SendReservation }
  | { kind: 'unknown'; reservation: SendReservation };

const isVoided = (r: SendReservation) => r.status === 'failed' && r.request_hash === VOID_REQUEST_HASH;

export async function voidReservation(
  db: SupabaseClient,
  accountId: string,
  key: string,
  apiKeyId: string | null,
): Promise<VoidResult> {
  const at = new Date().toISOString();
  const voidFields = {
    status: 'failed' as const,
    request_hash: VOID_REQUEST_HASH,
    lease_expires_at: null,
    error_code: VOID_ERROR_CODE,
    error_status: 409,
    error_message: 'Voided: confirmed not sent; this key can never send.',
    released_at: at,
    released_by_key_id: apiKeyId,
    updated_at: at,
  };

  for (let round = 0; round < 3; round += 1) {
    let existing = await loadReservation(db, accountId, key);
    if (!existing) {
      const { data, error } = await db
        .from('sdc_send_reservations')
        .insert({ account_id: accountId, idempotency_key: key, ...voidFields })
        .select(COLUMNS)
        .maybeSingle();
      if (!error && data) return { kind: 'voided', reservation: data as SendReservation, created: true };
      if (error && error.code !== '23505') {
        throw new ApiError('unavailable', 'Idempotency store unavailable. Nothing was changed.', 503);
      }
      continue; // a request reserved the key at the same moment: decide again
    }
    if (isVoided(existing)) return { kind: 'voided', reservation: existing, created: false };
    existing = await reconcileReservation(db, existing);
    if (existing.status === 'sent') return { kind: 'already_sent', reservation: existing };
    if (existing.status === 'sending') return { kind: 'in_progress', reservation: existing };
    if (existing.status === 'unknown') return { kind: 'unknown', reservation: existing };
    const { data } = await db
      .from('sdc_send_reservations')
      .update(voidFields)
      .eq('id', existing.id)
      .eq('status', 'failed')
      .eq('attempt_count', existing.attempt_count)
      .eq('request_hash', existing.request_hash)
      .select(COLUMNS)
      .maybeSingle();
    if (data) return { kind: 'voided', reservation: data as SendReservation, created: false };
    // Re-claimed or changed concurrently: decide again from the new state.
  }
  const latest = await loadReservation(db, accountId, key);
  if (latest && isVoided(latest)) return { kind: 'voided', reservation: latest, created: false };
  throw new ApiError('unavailable', 'The reservation kept changing. Nothing was voided.', 503);
}
