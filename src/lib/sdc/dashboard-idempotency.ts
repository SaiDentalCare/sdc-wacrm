// ============================================================
// KareOps Connect (SDC W1, dashboard) — durable idempotency for manual
// sends through POST /api/whatsapp/send.
//
// The inbox sends an `Idempotency-Key` header, generated once per send
// action and reused for that action's network retries
// (src/lib/sdc/dashboard-send.ts). The key is reserved in
// sdc_send_reservations through the same core as the public API, so:
//
//   - a retried or concurrent request with the key never reaches Meta
//     twice; it receives the stored outcome;
//   - an ambiguous outcome becomes `unknown` and is never resent; the
//     agent is told the message may have been delivered;
//   - without the header the route behaves exactly as upstream.
//
// Keys are namespaced per user (`ui:<user id>:<key>`), so agents in
// the same account can never replay or block each other's sends, and
// they cannot collide with public-API keys. The account and user ids
// come from requireRole(), never from the request. Reservations are
// written with the service role: the table is not exposed to users.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/flows/admin-client';
import { claimSend, executeReserved, hashMaterial, type Replay, type SendReservation } from './idempotency';

const DASHBOARD_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

export const DASHBOARD_UNKNOWN_MESSAGE =
  'Delivery could not be confirmed: the message may have reached the patient. It will not be resent automatically. Check the conversation (and, if needed, the patient) before sending it again.';

export type DashboardReservation =
  | { kind: 'none' }
  | { kind: 'response'; response: NextResponse }
  | { kind: 'claimed'; reservation: SendReservation; clientReference: string };

function errorResponse(code: string, message: string, status: number, headers: Record<string, string> = {}) {
  return NextResponse.json({ error: message, code }, { status, headers });
}

/** Dashboard JSON for a stored outcome (`{ success, … }` or `{ error, code }`). */
export function dashboardReplayResponse(replay: Replay): NextResponse {
  if (replay.kind === 'sent') {
    return NextResponse.json(
      {
        success: true,
        replayed: true,
        conversation_id: replay.result.conversation_id,
        message_id: replay.result.message_id,
        whatsapp_message_id: replay.result.whatsapp_message_id,
      },
      { headers: replay.headers },
    );
  }
  const message = replay.code === 'outcome_unknown' ? DASHBOARD_UNKNOWN_MESSAGE : replay.message;
  return errorResponse(replay.code, message, replay.status, replay.headers);
}

/** Everything that determines what is sent to which conversation. */
export function hashDashboardSend(conversationId: string, body: Record<string, unknown>): string {
  const pick = (k: string) => body[k] ?? null;
  return hashMaterial({
    ...(body.acceptance_mode ? { acceptance_mode: body.acceptance_mode } : {}),
    conversation_id: conversationId,
    message_type: pick('message_type'),
    content_text: pick('content_text'),
    media_url: pick('media_url'),
    filename: pick('filename'),
    template_name: pick('template_name'),
    template_language: pick('template_language'),
    template_params: pick('template_params'),
    template_message_params: pick('template_message_params'),
    interactive_payload: pick('interactive_payload'),
    reply_to_message_id: pick('reply_to_message_id'),
  });
}

/**
 * Reserve the request's Idempotency-Key, if it has one. Returns `none`
 * (no header: upstream behaviour), a response to give without sending
 * (bad key, replay, in progress, unknown), or ownership of the send.
 */
export async function reserveDashboardSend(
  request: Request,
  ctx: { accountId: string; userId: string; conversationId: string; body: Record<string, unknown> },
  db?: SupabaseClient,
): Promise<DashboardReservation> {
  const raw = request.headers.get('idempotency-key');
  if (raw === null) return { kind: 'none' };
  const key = raw.trim();
  if (!DASHBOARD_KEY.test(key)) {
    return {
      kind: 'response',
      response: errorResponse('bad_request', 'Idempotency-Key must be 8-128 characters of letters, digits, ".", "_", ":" or "-"', 400),
    };
  }
  const scopedKey = `ui:${ctx.userId}:${key}`;
  try {
    const claim = await claimSend(db ?? supabaseAdmin(), ctx.accountId, scopedKey, hashDashboardSend(ctx.conversationId, ctx.body));
    if (claim.kind === 'replay') return { kind: 'response', response: dashboardReplayResponse(claim.replay) };
    return { kind: 'claimed', reservation: claim.reservation, clientReference: scopedKey };
  } catch {
    // Store unreachable: refuse rather than send without protection.
    return {
      kind: 'response',
      response: errorResponse('unavailable', 'Duplicate-send protection is unavailable. Nothing was sent; try again shortly.', 503),
    };
  }
}

/** Run the send under the reservation and answer in the dashboard shape. */
export async function runDashboardReservedSend(
  reservation: SendReservation,
  conversationId: string,
  send: () => Promise<{ messageId: string; whatsappMessageId: string }>,
  db?: SupabaseClient,
): Promise<NextResponse> {
  const outcome = await executeReserved(db ?? supabaseAdmin(), reservation, async (track) => {
    track({ conversationId });
    const result = await send();
    return {
      message_id: result.messageId,
      whatsapp_message_id: result.whatsappMessageId,
      conversation_id: conversationId,
      contact_id: null,
      contact_created: false,
    };
  });
  switch (outcome.kind) {
    case 'sent':
      return NextResponse.json({
        success: true,
        conversation_id: conversationId,
        message_id: outcome.result.message_id,
        whatsapp_message_id: outcome.result.whatsapp_message_id,
      });
    case 'unknown':
      return errorResponse('outcome_unknown', DASHBOARD_UNKNOWN_MESSAGE, 502);
    default:
      return errorResponse(outcome.code, outcome.message, outcome.status);
  }
}
