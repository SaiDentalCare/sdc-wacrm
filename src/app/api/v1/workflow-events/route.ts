// ============================================================
// POST /api/v1/workflow-events — KareOps Connect (SDC Phase 9E).
//
// Dental reports one non-clinical business event for a linked contact. Published workflows with the
// `dental_event` trigger for that event start (now, or after their configured delay). Idempotent: the same
// `event_id` never starts a workflow twice. Auth: API key with `messages:send` (workflows may send).
//
// Body: { "event_id": "<Dental id, 8-120 of A-Z a-z 0-9 . _ : ->", "event": "appointment.booked" |
//         "appointment.rescheduled" | "appointment.cancelled" | "appointment.completed",
//         "contact_id": "<uuid>", "occurred_at": "<ISO time, at most 24 h old>", "appointment_ref": "<16-64 hex>" }
// No clinical fields are accepted: any other field is refused.
// Responses: 202 { status, queued, skipped }, 409 workflow_automation_off | workflow_paused, 400, 404.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { DENTAL_EVENTS } from '@/lib/sdc/workflows/program';
import { drainRuns, ingestEvent, workflowRuntimeEnabled } from '@/lib/sdc/workflows/runtime';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT_ID = /^[A-Za-z0-9._:-]{8,120}$/;
const REF = /^[a-f0-9]{16,64}$/;
const FIELDS = new Set(['event_id', 'event', 'contact_id', 'occurred_at', 'appointment_ref']);

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');
    if (!workflowRuntimeEnabled()) return fail('workflow_automation_off', 'Workflow automation is off on this deployment. Nothing was started.', 409);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('bad_request', 'Request body must be a JSON object', 400);
    for (const key of Object.keys(body)) if (!FIELDS.has(key)) return fail('bad_request', `'${key}' is not accepted`, 400);
    const occurred = Date.parse(String(body.occurred_at ?? ''));
    if (typeof body.event_id !== 'string' || !EVENT_ID.test(body.event_id) || !(DENTAL_EVENTS as readonly string[]).includes(String(body.event)) ||
        typeof body.contact_id !== 'string' || !UUID.test(body.contact_id) || typeof body.appointment_ref !== 'string' || !REF.test(body.appointment_ref) ||
        !Number.isFinite(occurred)) {
      return fail('bad_request', "'event_id', 'event', 'contact_id', 'occurred_at' and 'appointment_ref' are required and must be valid", 400);
    }
    const now = Date.now();
    // Late or future events are refused: nothing is backfilled.
    if (occurred < now - 86_400_000 || occurred > now + 300_000) return fail('event_stale', 'The event is too old or in the future. Nothing was started.', 409);
    const contactId = body.contact_id.toLowerCase();
    const { data: contact } = await ctx.supabase.from('contacts').select('id').eq('id', contactId).eq('account_id', ctx.accountId).maybeSingle();
    if (!contact) return fail('not_found', 'Contact not found', 404);
    const { data: conversation } = await ctx.supabase.from('conversations').select('id').eq('account_id', ctx.accountId).eq('contact_id', contactId).maybeSingle();
    const outcome = await ingestEvent(ctx.supabase, {
      accountId: ctx.accountId, eventKey: `dental:${body.event_id}`, source: 'dental', triggerTypes: ['dental_event'],
      contactId, conversationId: (conversation?.id as string | undefined) ?? null, occurredAt: new Date(occurred).toISOString(),
      facts: { dental_event: String(body.event), appointment_ref: body.appointment_ref },
    });
    if (outcome.status === 'paused') return fail('workflow_paused', 'Workflows are paused for this account. Nothing was started.', 409);
    if (outcome.status !== 'ingested') return fail('unavailable', 'Workflow intake is unavailable. Retry later.', 503);
    if (outcome.queued.length) {
      await drainRuns(ctx.supabase, { accountId: ctx.accountId, runIds: outcome.queued, limit: outcome.queued.length, deadline: Date.now() + 10_000 }).catch(() => null);
    }
    return ok({ status: 'accepted', queued: outcome.queued.length, skipped: outcome.skipped }, 202);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
