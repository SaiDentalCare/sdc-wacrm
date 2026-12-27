// ============================================================
// KareOps Connect (SDC Phase 9F) — send the appointment request Flow from the inbox.
//
//   POST agent+  Idempotency-Key (required)  { conversation_id, flow_kind: "appointment_request" }
//
// Goes through sendMessageToConversation (hosted sender pin, consent,
// test recipient, 24-hour window, meta_flow budget feature). Keys are
// namespaced per user like dashboard sends. An ambiguous outcome is
// reported as unknown and never resent.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { DASHBOARD_UNKNOWN_MESSAGE } from '@/lib/sdc/dashboard-idempotency';
import { sendFlowToConversation } from '@/lib/sdc/meta-flows/send';

export const maxDuration = 30;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9._:-]{8,128}$/;

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const limit = checkRateLimit(`send:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const key = request.headers.get('idempotency-key')?.trim() ?? '';
    if (!KEY.test(key)) return NextResponse.json({ error: 'Idempotency-Key is required (8-128 letters, digits, ".", "_", ":" or "-").', code: 'bad_request' }, { status: 400 });
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const conversationId = typeof body?.conversation_id === 'string' ? body.conversation_id : '';
    if (!UUID.test(conversationId)) return NextResponse.json({ error: 'conversation_id is required.', code: 'bad_request' }, { status: 400 });
    if (body?.flow_kind !== 'appointment_request') return NextResponse.json({ error: 'Choose a supported Flow.', code: 'bad_request' }, { status: 400 });
    const result = await sendFlowToConversation(supabaseAdmin(), {
      accountId: ctx.accountId, conversationId, flowKind: 'appointment_request', requestKey: `uif:${ctx.userId}:${key}`, senderId: ctx.userId,
    });
    if (result.kind === 'sent') return NextResponse.json({ success: true, replayed: result.replayed, message_id: result.messageId });
    if (result.kind === 'unknown') return NextResponse.json({ error: DASHBOARD_UNKNOWN_MESSAGE, code: 'outcome_unknown' }, { status: 409 });
    return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  } catch (err) {
    return toErrorResponse(err);
  }
}
