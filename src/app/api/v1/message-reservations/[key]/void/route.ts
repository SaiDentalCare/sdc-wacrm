// ============================================================
// KareOps Connect (SDC Phase 6A) — POST /api/v1/message-reservations/{key}/void
//
// Makes an Idempotency-Key permanently unable to send, after the caller
// established that the message was not sent (the dental server's audited
// Admin "not sent" resolution). Never sends and never deletes anything.
// Body: { "confirm_never_send": true }.
//
//   200 { data: { ...reservation, voided: true } }   voided (idempotent)
//   409 already_sent      the key's message was sent; nothing changed
//   409 in_progress       a request with the key is being sent right now
//   409 outcome_unknown   KareOps cannot tell whether it was sent
//
// Auth: API key with `messages:send`.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { parseIdempotencyKey, reservationView, voidReservation } from '@/lib/sdc/idempotency';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ key: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');
    const body = (await request.json().catch(() => null)) as { confirm_never_send?: unknown } | null;
    if (body?.confirm_never_send !== true) {
      return fail('bad_request', "'confirm_never_send' must be true", 400);
    }
    const key = parseIdempotencyKey(decodeURIComponent((await params).key));
    if (!key) return fail('bad_request', 'The Idempotency-Key is not valid', 400);

    const result = await voidReservation(ctx.supabase, ctx.accountId, key, ctx.keyId);
    const view = reservationView(result.reservation);
    switch (result.kind) {
      case 'voided':
        return ok({ ...view, voided: true });
      case 'already_sent':
        return fail('already_sent', 'A message was sent with this Idempotency-Key; nothing was changed', 409);
      case 'in_progress':
        return fail('in_progress', 'A request with this Idempotency-Key is being sent; try again later', 409);
      default:
        return fail('outcome_unknown', 'KareOps cannot tell whether this message was sent; nothing was changed', 409);
    }
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
