// ============================================================
// KareOps Connect (SDC W1) — GET /api/v1/message-reservations/{key}
//
// The outcome of a POST /api/v1/messages sent with this Idempotency-Key.
// Reconciles first: a reservation left `sending` past its lease becomes
// `unknown`, and an `unknown` one whose message is stored (linked by
// messages.sdc_client_reference) becomes `sent`. Never sends anything.
// SDC 9B.2: on the controlled live sender it adds `sender_budget` (state, feature, INR micros).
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
import { liveBudgetSender } from '@/lib/sdc/testing-mode';
import { readSenderAttempt } from '@/lib/sdc/sender-budget';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ key: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'messages:read');
    const key = parseIdempotencyKey(decodeURIComponent((await params).key));
    const reservation = key ? await loadReservation(ctx.supabase, ctx.accountId, key) : null;
    if (!reservation) return fail('not_found', 'No send with this Idempotency-Key', 404);
    const view = reservationView(await reconcileReservation(ctx.supabase, reservation));
    // SDC 9B.2: the controlled live sender's budget record for this key (reserved, released, settled…).
    const sender = liveBudgetSender(ctx.accountId);
    const budget = sender && key ? await readSenderAttempt(sender.phoneNumberId, ctx.accountId, key) : null;
    return ok(budget ? { ...view, sender_budget: budget } : view);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
