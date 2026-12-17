// ============================================================
// KareOps Connect (SDC W1) — GET /api/v1/message-reservations/{key}
//
// The outcome of a POST /api/v1/messages sent with this Idempotency-Key.
// Reconciles first: a reservation left `sending` past its lease becomes
// `unknown`, and an `unknown` one whose message is stored (linked by
// messages.sdc_client_reference) becomes `sent`. Never sends anything.
//
// Auth: API key with `messages:read`.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  loadReservation,
  parseIdempotencyKey,
  reconcileReservation,
  reservationView,
} from '@/lib/sdc/idempotency';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ key: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'messages:read');
    const key = parseIdempotencyKey(decodeURIComponent((await params).key));
    const reservation = key ? await loadReservation(ctx.supabase, ctx.accountId, key) : null;
    if (!reservation) return fail('not_found', 'No send with this Idempotency-Key', 404);
    return ok(reservationView(await reconcileReservation(ctx.supabase, reservation)));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
