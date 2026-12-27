// ============================================================
// KareOps Connect (SDC Phase 9H) — explicit marketing consent.
//
// Separate from WhatsApp messaging consent (sdc_002): a WhatsApp opt-in, a utility reminder or a service
// conversation never implies marketing consent. Stored in sdc_marketing_consent (sdc_011) and changed only
// through sdc_set_marketing_consent, which keeps the newest change (an opt-out wins a tie) and audits every
// call.
//   opt-in   admin or API only, with evidence (method, opaque reference, who captured it).
//   opt-out  admin, API, a promotions-only keyword ("STOP PROMOTIONS") or, by database trigger, any
//            WhatsApp STOP. A later WhatsApp START never restores marketing consent.
// Nothing here reads clinical records; the reference is an opaque id, never patient details.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/flows/admin-client';

import { ConsentEvidenceError, normalizeKeyword, OPT_IN_EVIDENCE_METHODS, type OptInEvidence } from './consent';
import { KareOpsPolicyError } from './policy';

export type MarketingConsentStatus = 'opted_in' | 'opted_out';
export type MarketingConsentSource = 'admin' | 'api' | 'keyword' | 'whatsapp_stop';

/** Promotions-only opt-out phrases. Plain STOP is a WhatsApp opt-out (consent.ts), which also ends marketing. */
export const MARKETING_OPT_OUT_KEYWORDS: readonly string[] = Object.freeze([
  'STOP PROMOTIONS', 'STOP PROMOTION', 'STOP PROMO', 'STOP OFFERS', 'STOP OFFER', 'STOP MARKETING', 'STOP ADS',
  'NO PROMOTIONS', 'NO OFFERS', 'NO MARKETING', 'UNSUBSCRIBE PROMOTIONS', 'UNSUBSCRIBE OFFERS', 'UNSUBSCRIBE MARKETING',
]);

/** The marketing opt-out an inbound text asks for, or null. KAREOPS_MARKETING_OPT_OUT_KEYWORDS adds words. */
export function parseMarketingOptOut(text: string | null | undefined, env: Record<string, string | undefined> = process.env): string | null {
  if (!text) return null;
  const normalized = normalizeKeyword(text);
  if (!normalized || normalized.length > 40) return null;
  const words = [...MARKETING_OPT_OUT_KEYWORDS, ...String(env.KAREOPS_MARKETING_OPT_OUT_KEYWORDS ?? '').split(',')]
    .map((word) => normalizeKeyword(word)).filter(Boolean);
  return words.includes(normalized) ? normalized : null;
}

function validEvidence(evidence: OptInEvidence | null | undefined): evidence is OptInEvidence {
  return Boolean(evidence) && (OPT_IN_EVIDENCE_METHODS as readonly string[]).includes(String(evidence?.method)) &&
    typeof evidence?.reference === 'string' && evidence.reference.trim().length >= 4 && evidence.reference.trim().length <= 200 &&
    typeof evidence.capturedBy === 'string' && evidence.capturedBy.trim().length >= 1 && evidence.capturedBy.trim().length <= 120;
}

export async function setMarketingConsent(
  args: {
    accountId: string;
    contactId: string;
    status: MarketingConsentStatus;
    source: MarketingConsentSource;
    changedAt?: string;
    evidence?: OptInEvidence | null;
    /** `webhook`, `api_key:<id>`, `user:<id>`. */
    actor?: string | null;
  },
  db: SupabaseClient = supabaseAdmin(),
): Promise<{ status: MarketingConsentStatus; applied: boolean }> {
  if (args.status === 'opted_in' && ((args.source !== 'admin' && args.source !== 'api') || !validEvidence(args.evidence))) {
    throw new ConsentEvidenceError('A marketing opt-in needs the patient\'s explicit marketing consent on record.');
  }
  const optIn = args.status === 'opted_in';
  const { data, error } = await db.rpc('sdc_set_marketing_consent', {
    p_account: args.accountId,
    p_contact: args.contactId,
    p_status: args.status,
    p_source: args.source,
    p_changed_at: args.changedAt ?? new Date().toISOString(),
    p_method: optIn ? args.evidence?.method ?? null : null,
    p_reference: optIn ? args.evidence?.reference.trim() ?? null : null,
    p_captured_by: optIn ? args.evidence?.capturedBy.trim() ?? null : null,
    p_actor: args.actor ?? null,
  });
  if (error) {
    if (error.code === '22023') throw new ConsentEvidenceError('A marketing opt-in needs the patient\'s explicit marketing consent on record.');
    if (error.code === 'P0002') throw new KareOpsPolicyError('marketing_consent_required', 'Contact not found.', 404);
    throw new KareOpsPolicyError('consent_unavailable', 'Marketing consent could not be recorded. Nothing changed. The operator must apply sdc_011.', 503);
  }
  const row = (Array.isArray(data) ? data[0] : data) as { status?: MarketingConsentStatus; applied?: boolean } | null;
  return { status: row?.status ?? args.status, applied: row?.applied === true };
}

const CHUNK = 200;

/** Marketing consent status per contact, account-scoped. Throws when it cannot be read. */
export async function marketingConsentStatuses(
  db: SupabaseClient, accountId: string, contactIds: string[],
): Promise<Map<string, MarketingConsentStatus>> {
  const out = new Map<string, MarketingConsentStatus>();
  const ids = [...new Set(contactIds)];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await db.from('sdc_marketing_consent').select('contact_id, status')
      .eq('account_id', accountId).in('contact_id', ids.slice(i, i + CHUNK));
    if (error) throw new KareOpsPolicyError('consent_unavailable', 'Marketing consent could not be verified. Nothing was sent.', 503);
    for (const row of (data ?? []) as { contact_id: string; status: MarketingConsentStatus }[]) out.set(row.contact_id, row.status);
  }
  return out;
}

export const MARKETING_CONSENT_MESSAGE = 'This contact has not given explicit marketing consent, or withdrew it. Nothing was sent.';

/** Read again immediately before every campaign submission. */
export async function assertMarketingConsent(db: SupabaseClient, accountId: string, contactId: string): Promise<void> {
  const statuses = await marketingConsentStatuses(db, accountId, [contactId]);
  if (statuses.get(contactId) !== 'opted_in') throw new KareOpsPolicyError('marketing_consent_required', MARKETING_CONSENT_MESSAGE);
}

/** A promotions-only opt-out from an inbound message. Never throws: the webhook must keep processing. */
export async function applyMarketingOptOutKeyword(args: {
  accountId: string; contactId: string; text: string | null | undefined; occurredAt: string;
}, db: SupabaseClient = supabaseAdmin()): Promise<boolean> {
  if (!parseMarketingOptOut(args.text)) return false;
  try {
    return (await setMarketingConsent({
      accountId: args.accountId, contactId: args.contactId, status: 'opted_out', source: 'keyword',
      changedAt: args.occurredAt, actor: 'webhook',
    }, db)).applied;
  } catch (err) {
    console.error('[kareops] marketing opt-out keyword not recorded:', err instanceof KareOpsPolicyError ? err.code : 'unknown');
    return false;
  }
}
