// ============================================================
// KareOps Connect (SDC W1) — POST /api/v1/message-reservations/{key}/release
//
// Explicit decision after reconciliation: the caller confirms the message
// was NOT delivered, so the same Idempotency-Key may be sent again. Only
// an `unknown` reservation can be released; the release is recorded with
// the API key that made it. Body: { "confirm_not_sent": true }.
//
// Auth: API key with `messages:send`.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  loadReservation,
  parseIdempotencyKey,
  reconcileReservation,
  releaseUnknown,
  reservationView,
} from '@/lib/sdc/idempotency';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ key: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');
    const body = (await request.json().catch(() => null)) as { confirm_not_sent?: unknown } | null;
    if (body?.confirm_not_sent !== true) {
      return fail('bad_request', "'confirm_not_sent' must be true", 400);
    }
    const key = parseIdempotencyKey(decodeURIComponent((await params).key));
    const found = key ? await loadReservation(ctx.supabase, ctx.accountId, key) : null;
    if (!found) return fail('not_found', 'No send with this Idempotency-Key', 404);

    // Reconcile first: a message that was in fact stored must never be released.
    const current = await reconcileReservation(ctx.supabase, found);
    if (current.status !== 'unknown') {
      return fail('not_releasable', `Only an unknown outcome can be released (status: ${current.status})`, 409);
    }
    const released = await releaseUnknown(ctx.supabase, current, ctx.keyId);
    if (!released) return fail('not_releasable', 'The reservation changed; read it again', 409);
    return ok(reservationView(released));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
