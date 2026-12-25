// ============================================================
// KareOps Connect (SDC patch W7) — STOP/START consent.
//
// Inbound: a message whose whole text is an opt-out keyword (STOP,
// UNSUBSCRIBE, रोको, ఆపండి, ...) opts the contact out; an opt-in keyword
// (START, शुरू करो, ప్రారంభించండి, ...) opts them back in. That message
// from the patient is the explicit, audited opt-in (its wamid is stored).
// Whole-message match only, so "please don't stop my treatment" never
// opts anyone out. Reviewed lists in English, Hindi and Telugu (native
// script and common romanisation) are below; ambiguous words are left
// out on purpose: CANCEL and END (used about appointments), bare बंद /
// BAND ("closed?"), bare शुरू / SHURU ("started").
//
// API restoration (opted_out → opted_in through PUT
// /api/v1/contacts/{id}/consent) requires recorded evidence of the
// patient's explicit opt-in; sdc_set_contact_consent enforces it too.
//
// Outbound: every send path (inbox replies, the public API, automations,
// flows, AI auto-replies and broadcasts) asks `assertContactCanReceive`
// / `optedOutContactIds` / `optedOutPhoneDigits` first. A consent read
// failure refuses the send: consent must never fail open.
//
// Storage: sdc_contact_consent + sdc_contact_consent_events
// (supabase/sdc/sdc_002), written only through sdc_set_contact_consent,
// which ignores changes older than the stored one.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/flows/admin-client';
import { KareOpsPolicyError } from './policy';

export type ConsentStatus = 'opted_out' | 'opted_in';
export type ConsentSource = 'inbound_keyword' | 'api' | 'admin';

/** Reviewed built-in opt-out keywords. Always active. */
export const OPT_OUT_KEYWORDS: Readonly<Record<'en' | 'hi' | 'te', readonly string[]>> = Object.freeze({
  en: ['STOP', 'STOP ALL', 'STOPALL', 'UNSUBSCRIBE', 'OPT OUT', 'OPTOUT', 'STOP MESSAGES', 'STOP MESSAGING'],
  hi: [
    'रोकें', 'रोको', 'बंद करें', 'बंद करो', 'मैसेज बंद करें', 'मैसेज बंद करो', 'संदेश बंद करें', 'संदेश बंद करो',
    'ROKO', 'ROKEN', 'BAND KARO', 'BAND KAREN', 'BANDH KARO', 'BANDH KAREN', 'MESSAGE BAND KARO', 'MESSAGE BAND KAREN', 'MSG BAND KARO',
  ],
  te: [
    'ఆపు', 'ఆపండి', 'ఆపేయండి', 'మెసేజ్‌లు ఆపండి', 'సందేశాలు ఆపండి',
    'AAPU', 'AAPANDI', 'APANDI', 'AAPEYANDI', 'APEYANDI', 'MESSAGES AAPANDI', 'MESSAGES APANDI',
  ],
});

/** Reviewed built-in opt-in keywords. Always active. */
export const OPT_IN_KEYWORDS: Readonly<Record<'en' | 'hi' | 'te', readonly string[]>> = Object.freeze({
  en: ['START', 'UNSTOP', 'SUBSCRIBE', 'OPT IN', 'OPTIN'],
  hi: [
    'शुरू करें', 'शुरू करो', 'चालू करें', 'चालू करो', 'मैसेज शुरू करें', 'मैसेज चालू करें',
    'SHURU KARO', 'SHURU KAREN', 'CHALU KARO', 'CHALU KAREN', 'CHAALU KARO', 'MESSAGE SHURU KARO', 'MESSAGE CHALU KARO',
  ],
  te: ['ప్రారంభించండి', 'మొదలుపెట్టండి', 'PRARAMBHINCHANDI', 'MODALUPETTANDI'],
});

/**
 * Uppercase (Latin), drop zero-width joiners, turn punctuation, emoji and
 * the danda into spaces, collapse spaces. Combining marks (\p{M}) are
 * KEPT: Devanagari and Telugu vowel signs and viramas are part of the
 * word, and stripping them would make रोको and ఆపండి unmatchable.
 */
export function normalizeKeyword(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .toUpperCase()
    .replace(/[^\p{L}\p{M}\p{N} ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function keywordSet(builtIn: Readonly<Record<string, readonly string[]>>, extra: string | undefined): Set<string> {
  const all = [...Object.values(builtIn).flat(), ...(extra ? extra.split(',') : [])];
  return new Set(all.map((k) => normalizeKeyword(k)).filter(Boolean));
}

/**
 * Returns the consent change an inbound text asks for, or null. The
 * reviewed built-in lists are always active; KAREOPS_OPT_OUT_KEYWORDS /
 * KAREOPS_OPT_IN_KEYWORDS (comma-separated) ADD clinic-specific words and
 * can never remove one. A word in both lists opts out.
 */
export function parseConsentKeyword(
  text: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): { status: ConsentStatus; keyword: string } | null {
  if (!text) return null;
  const normalized = normalizeKeyword(text);
  if (!normalized || normalized.length > 40) return null;
  if (keywordSet(OPT_OUT_KEYWORDS, env.KAREOPS_OPT_OUT_KEYWORDS).has(normalized)) {
    return { status: 'opted_out', keyword: normalized };
  }
  if (keywordSet(OPT_IN_KEYWORDS, env.KAREOPS_OPT_IN_KEYWORDS).has(normalized)) {
    return { status: 'opted_in', keyword: normalized };
  }
  return null;
}

export interface ConsentChange {
  status: ConsentStatus;
  applied: boolean;
  keyword: string | null;
}

export const OPT_IN_EVIDENCE_METHODS = ['whatsapp_message', 'written_form', 'electronic_form', 'verbal_recorded'] as const;
export type OptInEvidenceMethod = (typeof OPT_IN_EVIDENCE_METHODS)[number];

/**
 * Proof of a patient's explicit opt-in, recorded in the audit log. The
 * reference is an opaque id (form number, recording id, wamid): never
 * the patient's name, number or clinical details.
 */
export interface OptInEvidence {
  method: OptInEvidenceMethod;
  reference: string;
  capturedBy: string;
}

/** Thrown when an opt-in arrives without the evidence it needs. */
export class ConsentEvidenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConsentEvidenceError';
  }
}

export async function setContactConsent(
  args: {
    accountId: string;
    contactId: string;
    status: ConsentStatus;
    source: ConsentSource;
    keyword?: string | null;
    inboundMessageId?: string | null;
    changedAt?: string;
    evidence?: OptInEvidence | null;
    /** Who made the change: `webhook`, `api_key:<id>`, `user:<id>`. */
    actor?: string | null;
  },
  db: SupabaseClient = supabaseAdmin(),
): Promise<ConsentChange> {
  // Same rule the database enforces; checked here for a clear error.
  if (args.status === 'opted_in') {
    const explicit = args.source === 'inbound_keyword' ? Boolean(args.inboundMessageId) : Boolean(args.evidence);
    if (!explicit) throw new ConsentEvidenceError('An opt-in needs the patient\'s explicit consent on record.');
  }
  const { data, error } = await db.rpc('sdc_set_contact_consent', {
    p_account_id: args.accountId,
    p_contact_id: args.contactId,
    p_status: args.status,
    p_source: args.source,
    p_keyword: args.keyword ?? null,
    p_inbound_message_id: args.inboundMessageId ?? null,
    p_changed_at: args.changedAt ?? new Date().toISOString(),
    p_evidence_method: args.evidence?.method ?? null,
    p_evidence_reference: args.evidence?.reference ?? null,
    p_captured_by: args.evidence?.capturedBy ?? null,
    p_actor: args.actor ?? null,
  });
  if (error) {
    if (error.code === '22023') throw new ConsentEvidenceError('An opt-in needs the patient\'s explicit consent on record.');
    throw new Error(`consent update failed (${error.code ?? 'unknown'})`);
  }
  const row = (Array.isArray(data) ? data[0] : data) as { status: ConsentStatus; applied: boolean } | null;
  return { status: row?.status ?? args.status, applied: row?.applied === true, keyword: args.keyword ?? null };
}

/**
 * Apply STOP/START from an inbound message. Never throws: the webhook must
 * keep processing. Returns null when the text is not a keyword or the
 * update failed (logged by code only).
 */
export async function applyInboundConsentKeyword(args: {
  accountId: string;
  contactId: string;
  text: string | null | undefined;
  inboundMessageId: string;
  occurredAt: string;
}): Promise<ConsentChange | null> {
  const match = parseConsentKeyword(args.text);
  if (!match) return null;
  try {
    return await setContactConsent({
      accountId: args.accountId,
      contactId: args.contactId,
      status: match.status,
      source: 'inbound_keyword',
      keyword: match.keyword,
      inboundMessageId: args.inboundMessageId,
      changedAt: args.occurredAt,
      actor: 'webhook',
    });
  } catch (err) {
    console.error('[kareops] inbound consent keyword not recorded:', err instanceof Error ? err.message : 'unknown');
    return null;
  }
}

export const OPTED_OUT_MESSAGE =
  'This contact has opted out of WhatsApp messages (STOP). Nothing was sent. They must send START (or record their explicit opt-in) before anything else is sent.';

export async function getContactConsent(
  accountId: string,
  contactId: string,
  db: SupabaseClient = supabaseAdmin(),
): Promise<{
  status: ConsentStatus | null;
  source: ConsentSource | null;
  changedAt: string | null;
  evidenceMethod: OptInEvidenceMethod | null;
}> {
  const { data, error } = await db
    .from('sdc_contact_consent')
    .select('status, source, changed_at, evidence_method')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .maybeSingle();
  if (error) {
    throw new KareOpsPolicyError('consent_unavailable', 'Consent could not be verified. Nothing was sent.', 503);
  }
  const row = data as
    | { status: ConsentStatus; source: ConsentSource; changed_at: string; evidence_method: OptInEvidenceMethod | null }
    | null;
  return {
    status: row?.status ?? null,
    source: row?.source ?? null,
    changedAt: row?.changed_at ?? null,
    evidenceMethod: row?.evidence_method ?? null,
  };
}

/** Throws KareOpsPolicyError when the contact opted out or consent is unreadable. */
export async function assertContactCanReceive(accountId: string, contactId: string, { requireOptIn = false } = {}): Promise<void> {
  // Status only: the send path must not depend on the audit columns.
  const { data, error } = await supabaseAdmin()
    .from('sdc_contact_consent')
    .select('status')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .maybeSingle();
  if (error) {
    throw new KareOpsPolicyError('consent_unavailable', 'Consent could not be verified. Nothing was sent.', 503);
  }
  const status = (data as { status: ConsentStatus } | null)?.status;
  if (status === 'opted_out') {
    throw new KareOpsPolicyError('contact_opted_out', OPTED_OUT_MESSAGE);
  }
  if (requireOptIn && status !== 'opted_in') {
    throw new KareOpsPolicyError('testing_message_not_allowed', 'An explicit WhatsApp opt-in is required for this test contact.');
  }
}

const CHUNK = 200;

/** Opted-out contact ids among `contactIds`. Throws when consent is unreadable. */
export async function optedOutContactIds(accountId: string, contactIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const unique = [...new Set(contactIds.filter(Boolean))];
  for (let i = 0; i < unique.length; i += CHUNK) {
    const { data, error } = await supabaseAdmin()
      .from('sdc_contact_consent')
      .select('contact_id')
      .eq('account_id', accountId)
      .eq('status', 'opted_out')
      .in('contact_id', unique.slice(i, i + CHUNK));
    if (error) throw new KareOpsPolicyError('consent_unavailable', 'Consent could not be verified. Nothing was sent.', 503);
    for (const row of (data ?? []) as { contact_id: string }[]) out.add(row.contact_id);
  }
  return out;
}

/** Opted-out phone numbers (digits only) among `phones`. Throws when consent is unreadable. */
export async function optedOutPhoneDigits(accountId: string, phones: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const unique = [...new Set(phones.map((p) => (p ?? '').replace(/\D/g, '')).filter(Boolean))];
  for (let i = 0; i < unique.length; i += CHUNK) {
    const { data, error } = await supabaseAdmin()
      .from('sdc_contact_consent')
      .select('phone_digits')
      .eq('account_id', accountId)
      .eq('status', 'opted_out')
      .in('phone_digits', unique.slice(i, i + CHUNK));
    if (error) throw new KareOpsPolicyError('consent_unavailable', 'Consent could not be verified. Nothing was sent.', 503);
    for (const row of (data ?? []) as { phone_digits: string | null }[]) {
      if (row.phone_digits) out.add(row.phone_digits);
    }
  }
  return out;
}
