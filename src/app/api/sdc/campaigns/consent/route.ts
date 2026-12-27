// ============================================================
// KareOps Connect (SDC Phase 9H) — explicit marketing consent, recorded by an admin.
//
//   GET ?q=<name or last digits>   admin+: up to 10 contacts of the account with their WhatsApp and
//                                  marketing consent (phone shown as its last four digits only)
//   PUT                            admin+:
//     { contact_id, status: 'opted_out' }
//     { contact_id, status: 'opted_in', opt_in: { method, reference, captured_at } }
//       method: whatsapp_message | written_form | electronic_form | verbal_recorded
//       reference: an opaque id (form number, recording id); never a phone number or patient details
// Separate from WhatsApp consent: neither one ever changes the other here. A WhatsApp STOP also ends
// marketing consent in the database (sdc_011), and a later START does not restore it.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { campaignErrorResponse, campaignsUnavailable, jsonBody } from '@/lib/sdc/campaigns/http';
import { UUID } from '@/lib/sdc/campaigns/model';
import { OPT_IN_EVIDENCE_METHODS, type OptInEvidenceMethod } from '@/lib/sdc/consent';
import { marketingConsentStatuses, setMarketingConsent } from '@/lib/sdc/marketing-consent';

const LOOKS_LIKE_PHONE = /\d(?:[\s.-]?\d){8,}/;
const SKEW_MS = 5 * 60_000;
const bad = (error: string) => NextResponse.json({ error, code: 'bad_request' }, { status: 400 });

export async function GET(request: Request) {
  try {
    const unavailable = campaignsUnavailable();
    if (unavailable) return unavailable;
    const ctx = await requireRole('admin');
    const q = (new URL(request.url).searchParams.get('q') ?? '').trim().replace(/[%_,().*\\]/g, '');
    if (q.length < 2 || q.length > 60) return NextResponse.json({ contacts: [] });
    const admin = supabaseAdmin();
    const column = /^\d+$/.test(q) ? 'phone' : 'name';
    const { data, error } = await admin.from('contacts').select('id, name, phone').eq('account_id', ctx.accountId)
      .ilike(column, `%${q}%`).limit(10);
    if (error) return NextResponse.json({ error: 'Contacts could not be searched.', code: 'unavailable' }, { status: 503 });
    const rows = (data ?? []) as { id: string; name: string | null; phone: string | null }[];
    const ids = rows.map((row) => row.id);
    const [marketing, whatsapp] = await Promise.all([
      marketingConsentStatuses(admin, ctx.accountId, ids),
      ids.length
        ? admin.from('sdc_contact_consent').select('contact_id, status').eq('account_id', ctx.accountId).in('contact_id', ids)
          .then(({ data: consent }) => new Map(((consent ?? []) as { contact_id: string; status: string }[]).map((row) => [row.contact_id, row.status])))
        : new Map<string, string>(),
    ]);
    return NextResponse.json({
      contacts: rows.map((row) => ({
        id: row.id, name: row.name, phone_last4: String(row.phone ?? '').replace(/\D/g, '').slice(-4),
        whatsapp: whatsapp.get(row.id) ?? null, marketing: marketing.get(row.id) ?? null,
      })),
    });
  } catch (err) {
    return campaignErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    const unavailable = campaignsUnavailable();
    if (unavailable) return unavailable;
    const ctx = await requireRole('admin');
    const limit = checkRateLimit(`sdc-campaigns:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = ((await jsonBody(request)) ?? {}) as Record<string, unknown>;
    if (typeof body.contact_id !== 'string' || !UUID.test(body.contact_id)) return bad('contact_id is required.');
    if (body.status !== 'opted_in' && body.status !== 'opted_out') return bad("status must be 'opted_in' or 'opted_out'.");
    const admin = supabaseAdmin();
    if (body.status === 'opted_out') {
      const change = await setMarketingConsent({ accountId: ctx.accountId, contactId: body.contact_id, status: 'opted_out', source: 'admin', actor: `user:${ctx.userId}` }, admin);
      return NextResponse.json({ contact_id: body.contact_id, ...change });
    }
    const optIn = body.opt_in && typeof body.opt_in === 'object' ? (body.opt_in as Record<string, unknown>) : null;
    const method = optIn?.method as OptInEvidenceMethod;
    const reference = typeof optIn?.reference === 'string' ? optIn.reference.trim() : '';
    const capturedAt = typeof optIn?.captured_at === 'string' ? Date.parse(optIn.captured_at) : NaN;
    if (!optIn || !OPT_IN_EVIDENCE_METHODS.includes(method)) {
      return NextResponse.json({ error: "A marketing opt-in needs opt_in: { method, reference, captured_at } recording the patient's explicit consent to promotions.", code: 'opt_in_evidence_required' }, { status: 422 });
    }
    if (reference.length < 4 || reference.length > 200 || LOOKS_LIKE_PHONE.test(reference)) {
      return bad('opt_in.reference is an opaque id of 4-200 characters (form number, recording id), never a phone number.');
    }
    if (!Number.isFinite(capturedAt) || capturedAt > Date.now() + SKEW_MS) return bad('opt_in.captured_at is when the patient agreed, not in the future.');
    const change = await setMarketingConsent({
      accountId: ctx.accountId, contactId: body.contact_id, status: 'opted_in', source: 'admin', changedAt: new Date(capturedAt).toISOString(),
      evidence: { method, reference, capturedBy: `user:${ctx.userId}` }, actor: `user:${ctx.userId}`,
    }, admin);
    return NextResponse.json({ contact_id: body.contact_id, ...change });
  } catch (err) {
    return campaignErrorResponse(err);
  }
}
