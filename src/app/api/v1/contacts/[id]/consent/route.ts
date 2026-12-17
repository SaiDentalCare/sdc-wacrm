// ============================================================
// KareOps Connect (SDC W7) — contact consent for the public API.
//
//   GET /api/v1/contacts/{id}/consent   (contacts:read)
//   PUT /api/v1/contacts/{id}/consent   (contacts:write)
//
// Opt-out — always accepted, no evidence needed:
//   { "status": "opted_out", "changed_at"?: ISO-8601 }
//
// Opt-in — accepted only with the patient's explicit opt-in on record:
//   { "status": "opted_in",
//     "opt_in": {
//       "method": "whatsapp_message" | "written_form" | "electronic_form" | "verbal_recorded",
//       "reference": "<opaque id: form no., recording id, wamid>",
//       "captured_at": ISO-8601,           // when the patient opted in
//       "captured_by": "<staff id or role>"
//     } }
//
//   - `whatsapp_message`: `reference` must be the wamid of an inbound
//     message from this contact; its time is used as the opt-in time.
//   - The opt-in must be later than the opt-out it overrides (409
//     `opt_in_predates_opt_out`); an older consent never undoes a newer
//     STOP.
//   - `reference` and `captured_by` must not contain phone numbers or
//     patient details: they are stored in the audit log.
//
// The contact must belong to the key's account. Every attempt, applied
// or not, is written to sdc_contact_consent_events with the API key id.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { badRequest, fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  ConsentEvidenceError,
  getContactConsent,
  OPT_IN_EVIDENCE_METHODS,
  setContactConsent,
  type OptInEvidence,
  type OptInEvidenceMethod,
} from '@/lib/sdc/consent';
import { kareOpsApiResponse } from '@/lib/sdc/http';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SKEW_MS = 5 * 60_000;
// A run of 9+ digits (ignoring spaces, dots and dashes) looks like a phone number.
const LOOKS_LIKE_PHONE = /\d(?:[\s.-]?\d){8,}/;

type Db = Awaited<ReturnType<typeof requireApiKey>>['supabase'];

async function contactInAccount(db: Db, accountId: string, id: string) {
  const { data, error } = await db.from('contacts').select('id').eq('id', id).eq('account_id', accountId).maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

function parseTime(raw: unknown, field: string): number {
  const parsed = typeof raw === 'string' ? Date.parse(raw) : NaN;
  if (!Number.isFinite(parsed) || parsed > Date.now() + SKEW_MS) {
    throw badRequest(`'${field}' must be an ISO-8601 time that is not in the future`);
  }
  return parsed;
}

function opaqueText(raw: unknown, field: string, max: number): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value.length < 3 || value.length > max) throw badRequest(`'${field}' must be 3-${max} characters`);
  if (LOOKS_LIKE_PHONE.test(value)) {
    throw badRequest(`'${field}' must not contain a phone number; use an opaque reference`);
  }
  return value;
}

/** Time of an inbound WhatsApp message from this contact, or null. */
async function inboundMessageTime(db: Db, accountId: string, contactId: string, wamid: string): Promise<number | null> {
  const { data: conversations, error: convError } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .eq('contact_id', contactId);
  if (convError) throw convError;
  const ids = ((conversations ?? []) as { id: string }[]).map((c) => c.id);
  if (ids.length === 0) return null;
  const { data, error } = await db
    .from('messages')
    .select('created_at')
    .in('conversation_id', ids)
    .eq('message_id', wamid)
    .eq('sender_type', 'customer')
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  const row = data as { created_at: string } | null;
  return row ? Date.parse(row.created_at) : null;
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireApiKey(request, 'contacts:read');
    const { id } = await params;
    if (!UUID.test(id) || !(await contactInAccount(ctx.supabase, ctx.accountId, id))) {
      return fail('not_found', 'Contact not found', 404);
    }
    const consent = await getContactConsent(ctx.accountId, id, ctx.supabase);
    return ok({
      contact_id: id,
      status: consent.status ?? 'opted_in',
      recorded: consent.status !== null,
      source: consent.source,
      changed_at: consent.changedAt,
      evidence_method: consent.evidenceMethod,
    });
  } catch (err) {
    return kareOpsApiResponse(err) ?? toApiErrorResponse(err);
  }
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireApiKey(request, 'contacts:write');
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as
      | { status?: unknown; changed_at?: unknown; opt_in?: unknown }
      | null;
    if (body?.status !== 'opted_out' && body?.status !== 'opted_in') {
      throw badRequest("'status' must be 'opted_out' or 'opted_in'");
    }
    if (!UUID.test(id) || !(await contactInAccount(ctx.supabase, ctx.accountId, id))) {
      return fail('not_found', 'Contact not found', 404);
    }

    if (body.status === 'opted_out') {
      const changedAt = new Date(body.changed_at === undefined ? Date.now() : parseTime(body.changed_at, 'changed_at')).toISOString();
      const change = await setContactConsent(
        { accountId: ctx.accountId, contactId: id, status: 'opted_out', source: 'api', changedAt, actor: `api_key:${ctx.keyId}` },
        ctx.supabase,
      );
      return ok({ contact_id: id, status: change.status, applied: change.applied, changed_at: changedAt });
    }

    // ---- opt-in: explicit, evidenced, newer than the opt-out ----
    const optIn = body.opt_in && typeof body.opt_in === 'object' ? (body.opt_in as Record<string, unknown>) : null;
    if (!optIn) {
      return fail(
        'opt_in_evidence_required',
        "Restoring consent needs 'opt_in': { method, reference, captured_at, captured_by } recording the patient's explicit opt-in.",
        422,
      );
    }
    const method = optIn.method as OptInEvidenceMethod;
    if (!OPT_IN_EVIDENCE_METHODS.includes(method)) {
      throw badRequest(`'opt_in.method' must be one of: ${OPT_IN_EVIDENCE_METHODS.join(', ')}`);
    }
    const reference = opaqueText(optIn.reference, 'opt_in.reference', 200);
    const capturedBy = opaqueText(optIn.captured_by, 'opt_in.captured_by', 100);
    let capturedAt = parseTime(optIn.captured_at, 'opt_in.captured_at');

    if (method === 'whatsapp_message') {
      const sentAt = await inboundMessageTime(ctx.supabase, ctx.accountId, id, reference);
      if (sentAt === null) {
        return fail(
          'opt_in_evidence_invalid',
          "'opt_in.reference' must be the WhatsApp message id of an inbound message from this contact",
          422,
        );
      }
      capturedAt = sentAt;
    }

    const current = await getContactConsent(ctx.accountId, id, ctx.supabase);
    if (current.status === 'opted_out' && current.changedAt && capturedAt <= Date.parse(current.changedAt)) {
      return fail(
        'opt_in_predates_opt_out',
        'The recorded opt-in is not later than the patient\'s opt-out. A new, explicit opt-in is needed.',
        409,
      );
    }

    const evidence: OptInEvidence = { method, reference, capturedBy };
    const changedAt = new Date(capturedAt).toISOString();
    const change = await setContactConsent(
      {
        accountId: ctx.accountId,
        contactId: id,
        status: 'opted_in',
        source: 'api',
        changedAt,
        evidence,
        inboundMessageId: method === 'whatsapp_message' ? reference : null,
        actor: `api_key:${ctx.keyId}`,
      },
      ctx.supabase,
    );
    return ok({ contact_id: id, status: change.status, applied: change.applied, changed_at: changedAt, evidence_method: method });
  } catch (err) {
    if (err instanceof ConsentEvidenceError) return fail('opt_in_evidence_required', err.message, 422);
    return kareOpsApiResponse(err) ?? toApiErrorResponse(err);
  }
}
