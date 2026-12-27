// ============================================================
// KareOps Connect (SDC Phase 9H) — campaign audience: account-scoped eligibility with exclusion reasons.
//
// Inputs are contacts, admin-approved segment tags and consent records only. Clinical records, custom
// fields, imports and Dental data are never read. Every query is scoped by account id (service role), so
// isolation never depends on RLS. The same checks run for the approval preview and again for each
// recipient immediately before its send.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { manualTestingMode, testPhoneDigits } from '@/lib/sdc/testing-mode';
import { marketingConsentStatuses } from '@/lib/sdc/marketing-consent';

import { CAMPAIGN_LIMITS, CampaignError, FREQUENCY_STATES, phoneHash, type CampaignAudience } from './model';

type Env = Record<string, string | undefined>;

export const EXCLUSION_REASONS = [
  'contact_missing', 'invalid_phone', 'whatsapp_opted_out', 'marketing_opted_out', 'no_marketing_consent',
  'no_whatsapp_opt_in', 'excluded_segment', 'not_in_segment', 'not_test_recipient', 'frequency_cap', 'duplicate_phone',
  'phone_changed',
] as const;
export type ExclusionReason = (typeof EXCLUSION_REASONS)[number];

export interface CampaignSettingsView {
  paused: boolean;
  segment_tag_ids: string[];
  frequency_days: number;
}

export interface EligibleContact { contact_id: string; phone_hash: string }
export interface AudienceResult {
  eligible: EligibleContact[];
  exclusions: Partial<Record<ExclusionReason, number>>;
  considered: number;
}

const CHUNK = 200;
const chunks = <T,>(list: T[]) => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));
const unavailable = () => new CampaignError('audience_unavailable', 'The audience could not be verified. Nothing was approved or sent.', 503);

/** Segment tags must be admin-approved for this account; nothing else segments a campaign. */
export function assertApprovedSegments(audience: CampaignAudience, settings: CampaignSettingsView): void {
  const approved = new Set(settings.segment_tag_ids);
  if ([...audience.tag_ids, ...audience.exclude_tag_ids].some((id) => !approved.has(id))) {
    throw new CampaignError('segment_not_approved', 'Only segments an admin approved for marketing can be used.');
  }
}

async function tagMembers(db: SupabaseClient, tagIds: string[], contactIds?: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!tagIds.length) return out;
  const groups = contactIds ? chunks(contactIds) : [null];
  for (const group of groups) {
    let query = db.from('contact_tags').select('contact_id').in('tag_id', tagIds);
    if (group) query = query.in('contact_id', group);
    const { data, error } = await query.limit(CAMPAIGN_LIMITS.candidatesMax + 1);
    if (error) throw unavailable();
    for (const row of (data ?? []) as { contact_id: string }[]) out.add(row.contact_id);
  }
  return out;
}

/** Candidate contact ids: only contacts with recorded marketing consent can ever be eligible. */
async function candidates(db: SupabaseClient, accountId: string, audience: CampaignAudience): Promise<{ ids: string[]; outside: Partial<Record<ExclusionReason, number>> }> {
  const outside: Partial<Record<ExclusionReason, number>> = {};
  if (audience.type === 'tags') {
    const members = [...await tagMembers(db, audience.tag_ids)];
    if (members.length > CAMPAIGN_LIMITS.candidatesMax) throw new CampaignError('audience_too_large', `Segments over ${CAMPAIGN_LIMITS.candidatesMax} contacts cannot be previewed. Choose a narrower segment.`);
    return { ids: members, outside };
  }
  const { data, error } = await db.from('sdc_marketing_consent').select('contact_id').eq('account_id', accountId).eq('status', 'opted_in')
    .limit(CAMPAIGN_LIMITS.candidatesMax + 1);
  if (error) throw unavailable();
  const ids = ((data ?? []) as { contact_id: string }[]).map((row) => row.contact_id);
  if (ids.length > CAMPAIGN_LIMITS.candidatesMax) throw new CampaignError('audience_too_large', `Over ${CAMPAIGN_LIMITS.candidatesMax} consented contacts. Choose a segment.`);
  // Everyone else in the account is outside the audience for lack of marketing consent (counts only).
  const [total, optedOut] = await Promise.all([
    db.from('contacts').select('id', { count: 'exact', head: true }).eq('account_id', accountId),
    db.from('sdc_marketing_consent').select('contact_id', { count: 'exact', head: true }).eq('account_id', accountId).eq('status', 'opted_out'),
  ]);
  if (total.error || optedOut.error) throw unavailable();
  const marketingOut = optedOut.count ?? 0;
  const none = Math.max((total.count ?? 0) - ids.length - marketingOut, 0);
  if (marketingOut) outside.marketing_opted_out = marketingOut;
  if (none) outside.no_marketing_consent = none;
  return { ids, outside };
}

/**
 * Evaluates contacts in order; each excluded contact counts once, under its first reason. Duplicate phone
 * numbers keep the first contact (by id) only.
 */
export async function evaluateContacts(
  db: SupabaseClient,
  accountId: string,
  contactIds: string[],
  audience: CampaignAudience,
  settings: CampaignSettingsView,
  options: { now: Date; env?: Env; excludeCampaignId?: string; checkSegment?: boolean },
): Promise<{ eligible: EligibleContact[]; excluded: Map<string, ExclusionReason> }> {
  const env = options.env ?? process.env;
  const ids = [...new Set(contactIds)].sort();
  const excluded = new Map<string, ExclusionReason>();
  const exclude = (id: string, reason: ExclusionReason) => { if (!excluded.has(id)) excluded.set(id, reason); };

  const contacts = new Map<string, string>();
  for (const group of chunks(ids)) {
    const { data, error } = await db.from('contacts').select('id, phone').eq('account_id', accountId).in('id', group);
    if (error) throw unavailable();
    for (const row of (data ?? []) as { id: string; phone: string | null }[]) contacts.set(row.id, String(row.phone ?? ''));
  }
  for (const id of ids) if (!contacts.has(id)) exclude(id, 'contact_missing');
  const present = ids.filter((id) => contacts.has(id));
  const digitsOf = new Map<string, string>();
  for (const id of present) {
    const digits = testPhoneDigits(contacts.get(id) ?? '');
    if (digits) digitsOf.set(id, digits); else exclude(id, 'invalid_phone');
  }
  const live = () => present.filter((id) => !excluded.has(id));

  const whatsapp = new Map<string, string>();
  const marketing = await marketingConsentStatuses(db, accountId, live()).catch(() => { throw unavailable(); });
  for (const group of chunks(live())) {
    const { data, error } = await db.from('sdc_contact_consent').select('contact_id, status').eq('account_id', accountId).in('contact_id', group);
    if (error) throw unavailable();
    for (const row of (data ?? []) as { contact_id: string; status: string }[]) whatsapp.set(row.contact_id, row.status);
  }
  for (const id of live()) {
    if (whatsapp.get(id) === 'opted_out') exclude(id, 'whatsapp_opted_out');
    else if (marketing.get(id) === 'opted_out') exclude(id, 'marketing_opted_out');
    else if (marketing.get(id) !== 'opted_in') exclude(id, 'no_marketing_consent');
    else if (whatsapp.get(id) !== 'opted_in') exclude(id, 'no_whatsapp_opt_in');
  }

  if (options.checkSegment && audience.type === 'tags' && live().length) {
    const members = await tagMembers(db, audience.tag_ids, live());
    for (const id of live()) if (!members.has(id)) exclude(id, 'not_in_segment');
  }
  if (audience.exclude_tag_ids.length && live().length) {
    const members = await tagMembers(db, audience.exclude_tag_ids, live());
    for (const id of live()) if (members.has(id)) exclude(id, 'excluded_segment');
  }

  const testing = manualTestingMode(env);
  if (testing.enabled) for (const id of live()) if (!testing.recipients.has(digitsOf.get(id) ?? '')) exclude(id, 'not_test_recipient');

  // Cross-campaign frequency cap: any campaign recipient sent (or possibly sent) recently to this contact or
  // to its number under another contact.
  const since = new Date(options.now.getTime() - settings.frequency_days * 86_400_000).toISOString();
  const hashOf = new Map(live().map((id) => [id, phoneHash(digitsOf.get(id) as string)]));
  const recentContacts = new Set<string>();
  const recentPhones = new Set<string>();
  for (const group of chunks(live())) {
    const hashes = [...new Set(group.map((id) => hashOf.get(id) as string))];
    const recent = (column: 'contact_id' | 'phone_hash', values: string[]) => {
      let query = db.from('sdc_campaign_recipients').select('contact_id, phone_hash').eq('account_id', accountId)
        .in(column, values).in('state', [...FREQUENCY_STATES]).gte('claimed_at', since);
      if (options.excludeCampaignId) query = query.neq('campaign_id', options.excludeCampaignId);
      return query;
    };
    const [byContact, byPhone] = await Promise.all([recent('contact_id', group), recent('phone_hash', hashes)]);
    if (byContact.error || byPhone.error) throw unavailable();
    for (const row of [...(byContact.data ?? []), ...(byPhone.data ?? [])] as { contact_id: string | null; phone_hash: string }[]) {
      if (row.contact_id) recentContacts.add(row.contact_id);
      recentPhones.add(row.phone_hash);
    }
  }
  for (const id of live()) if (recentContacts.has(id) || recentPhones.has(hashOf.get(id) as string)) exclude(id, 'frequency_cap');

  const seen = new Set<string>();
  const eligible: EligibleContact[] = [];
  for (const id of live()) {
    const hash = hashOf.get(id) as string;
    if (seen.has(hash)) { exclude(id, 'duplicate_phone'); continue; }
    seen.add(hash);
    eligible.push({ contact_id: id, phone_hash: hash });
  }
  return { eligible, excluded };
}

/** The approval preview: eligible recipients and how many were left out, by reason. */
export async function resolveCampaignAudience(
  db: SupabaseClient,
  accountId: string,
  audience: CampaignAudience,
  settings: CampaignSettingsView,
  options: { now: Date; env?: Env; excludeCampaignId?: string },
): Promise<AudienceResult> {
  assertApprovedSegments(audience, settings);
  const { ids, outside } = await candidates(db, accountId, audience);
  const { eligible, excluded } = await evaluateContacts(db, accountId, ids, audience, settings, options);
  const exclusions: Partial<Record<ExclusionReason, number>> = { ...outside };
  for (const reason of excluded.values()) exclusions[reason] = (exclusions[reason] ?? 0) + 1;
  return { eligible, exclusions, considered: ids.length };
}

/**
 * One recipient, immediately before its send: null when still eligible, otherwise the reason. A number
 * changed since approval is not the approved recipient any more.
 */
export async function recipientExclusion(
  db: SupabaseClient,
  accountId: string,
  recipient: { contact_id: string; phone_hash: string },
  audience: CampaignAudience,
  settings: CampaignSettingsView,
  options: { now: Date; env?: Env; campaignId: string },
): Promise<ExclusionReason | null> {
  const { eligible, excluded } = await evaluateContacts(db, accountId, [recipient.contact_id], audience, settings, {
    now: options.now, env: options.env, excludeCampaignId: options.campaignId, checkSegment: true,
  });
  const reason = excluded.get(recipient.contact_id);
  if (reason) return reason;
  return eligible[0]?.phone_hash === recipient.phone_hash ? null : 'phone_changed';
}
