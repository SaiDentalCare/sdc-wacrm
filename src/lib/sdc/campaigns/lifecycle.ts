// ============================================================
// KareOps Connect (SDC Phase 9H) — campaign lifecycle: settings, drafts, preview, approval, schedule,
// start, pause, resume and cancel, plus the read views.
//
//   draft ──approve──▶ approved ──schedule──▶ scheduled ──(due)──▶ running ──(all done)──▶ completed
//     ▲                   │  └────────start now──────────────────────▶ │  ▲
//     └──edit (approved/scheduled: new revision, approval cleared)     pause│  │resume
//                                                                       ▼  │
//   cancel: approved / scheduled / running / paused ──▶ cancelled      paused
//
// Every write is a compare-and-set on (id, account, status[, revision]); the account id always comes from
// the caller's session or API key. A live start first holds the approved maximum spend against the
// sender-wide budget (sdc_reserve_campaign_hold); completion and cancellation release the unconsumed part.
// Service-role client only: the campaign tables have no API-role grants.
// ============================================================

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { clinicPolicyOptIn, KareOpsPolicyError } from '@/lib/sdc/policy';
import { marketingCampaignDeployment, assertAllowlistedMarketingTemplate } from '@/lib/sdc/marketing-templates';
import { liveBudgetSender } from '@/lib/sdc/testing-mode';
import { assertUtilityTemplateParams, templateContentHash } from '@/lib/sdc/utility-templates';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';

import { assertApprovedSegments, resolveCampaignAudience, type AudienceResult, type CampaignSettingsView } from './audience';
import {
  ACTIVE_STATUSES, approvalHash, audienceHash, CAMPAIGN_COLUMNS, CAMPAIGN_LIMITS, CampaignError, EDITABLE_STATUSES,
  isClinicalTagName, normalizeCampaign, parseCampaignInput, recipientKey, RECIPIENT_STATES, UUID,
  type CampaignInput, type CampaignRow, type CampaignStatus, type RecipientState,
} from './model';

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

const iso = (date: Date) => date.toISOString();
const unavailable = (what = 'Campaigns') => new CampaignError('campaigns_unavailable', `${what} could not be read. Nothing changed. The operator must apply sdc_011.`, 503);

// ------------------------------------------------------------
// Settings
// ------------------------------------------------------------

export interface CampaignSettings extends CampaignSettingsView {
  paused_at: string | null;
  updated_at: string | null;
}

export const DEFAULT_CAMPAIGN_SETTINGS: CampaignSettings = Object.freeze({
  paused: false, segment_tag_ids: [], frequency_days: 7, paused_at: null, updated_at: null,
}) as CampaignSettings;

/** Null when the settings cannot be read (sdc_011 missing): every caller then fails closed. */
export async function loadCampaignSettings(db: SupabaseClient, accountId: string): Promise<CampaignSettings | null> {
  const { data, error } = await db.from('sdc_campaign_settings').select('paused, paused_at, segment_tag_ids, frequency_days, updated_at')
    .eq('account_id', accountId).maybeSingle();
  if (error) return null;
  if (!data) return { ...DEFAULT_CAMPAIGN_SETTINGS, segment_tag_ids: [] };
  const row = data as Row;
  return {
    paused: row.paused === true,
    paused_at: (row.paused_at as string | null) ?? null,
    segment_tag_ids: Array.isArray(row.segment_tag_ids) ? (row.segment_tag_ids as string[]).map(String) : [],
    frequency_days: Number(row.frequency_days ?? 7),
    updated_at: (row.updated_at as string | null) ?? null,
  };
}

/** Admin only (enforced by the route). Segments must be account tags whose names pass the clinical screen. */
export async function saveCampaignSettings(db: SupabaseClient, accountId: string, userId: string, body: unknown, now = new Date()): Promise<CampaignSettings> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new CampaignError('bad_request', 'Request body must be a JSON object.');
  const input = body as Row;
  const unknown = Object.keys(input).filter((key) => !['paused', 'segment_tag_ids', 'frequency_days'].includes(key));
  if (unknown.length) throw new CampaignError('bad_request', `Unknown field: ${unknown[0].slice(0, 40)}.`);
  const patch: Row = {};
  if (Object.hasOwn(input, 'paused')) {
    if (typeof input.paused !== 'boolean') throw new CampaignError('bad_request', 'paused must be true or false.');
    Object.assign(patch, { paused: input.paused, paused_at: input.paused ? iso(now) : null, paused_by: input.paused ? userId : null });
  }
  if (Object.hasOwn(input, 'frequency_days')) {
    const days = input.frequency_days;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 30) throw new CampaignError('bad_request', 'frequency_days is a whole number from 1 to 30.');
    patch.frequency_days = days;
  }
  if (Object.hasOwn(input, 'segment_tag_ids')) {
    const ids = input.segment_tag_ids;
    if (!Array.isArray(ids) || ids.length > CAMPAIGN_LIMITS.segmentTagsMax || ids.some((id) => typeof id !== 'string' || !UUID.test(id))) {
      throw new CampaignError('bad_request', `segment_tag_ids is a list of up to ${CAMPAIGN_LIMITS.segmentTagsMax} tag ids.`);
    }
    const unique = [...new Set((ids as string[]).map((id) => id.toLowerCase()))];
    if (unique.length) {
      const { data, error } = await db.from('tags').select('id, name').eq('account_id', accountId).in('id', unique);
      if (error) throw unavailable('Tags');
      const tags = (data ?? []) as { id: string; name: string }[];
      if (tags.length !== unique.length) throw new CampaignError('segment_not_found', 'A segment is not a tag of this account.', 404);
      const clinical = tags.find((tag) => isClinicalTagName(String(tag.name)));
      if (clinical) throw new CampaignError('segment_tag_clinical', 'A tag that names a treatment, condition or other health information can never segment marketing.');
    }
    patch.segment_tag_ids = unique.sort();
  }
  if (!Object.keys(patch).length) throw new CampaignError('bad_request', 'Nothing to change.');
  const { error } = await db.from('sdc_campaign_settings').upsert(
    { account_id: accountId, ...patch, updated_by: userId, updated_at: iso(now) }, { onConflict: 'account_id' },
  );
  if (error) throw unavailable('Campaign settings');
  console.info('[kareops] campaign settings changed', { account: accountId, by: userId, fields: Object.keys(patch) });
  const settings = await loadCampaignSettings(db, accountId);
  if (!settings) throw unavailable('Campaign settings');
  return settings;
}

// ------------------------------------------------------------
// Reads
// ------------------------------------------------------------

export async function loadCampaign(db: SupabaseClient, accountId: string, id: string): Promise<CampaignRow> {
  if (!UUID.test(id)) throw new CampaignError('not_found', 'Campaign not found.', 404);
  const { data, error } = await db.from('sdc_campaigns').select(CAMPAIGN_COLUMNS).eq('id', id).eq('account_id', accountId).maybeSingle();
  if (error) throw unavailable();
  if (!data) throw new CampaignError('not_found', 'Campaign not found.', 404);
  return normalizeCampaign(data as Row);
}

export async function listCampaigns(db: SupabaseClient, accountId: string): Promise<CampaignRow[]> {
  const { data, error } = await db.from('sdc_campaigns').select(CAMPAIGN_COLUMNS).eq('account_id', accountId)
    .order('created_at', { ascending: false }).limit(50);
  if (error) throw unavailable();
  return ((data ?? []) as Row[]).map(normalizeCampaign);
}

async function casUpdate(db: SupabaseClient, campaign: CampaignRow, from: readonly CampaignStatus[], patch: Row, now: Date, revision = true): Promise<CampaignRow | null> {
  let query = db.from('sdc_campaigns').update({ ...patch, updated_at: iso(now) })
    .eq('id', campaign.id).eq('account_id', campaign.account_id).in('status', [...from]);
  if (revision) query = query.eq('revision', campaign.revision);
  const { data, error } = await query.select(CAMPAIGN_COLUMNS).maybeSingle();
  if (error) throw new CampaignError('campaign_conflict', 'The campaign could not be updated. Nothing changed.', 409);
  return data ? normalizeCampaign(data as Row) : null;
}

const conflict = () => new CampaignError('campaign_changed', 'The campaign changed in the meantime. Reload it and try again.', 409);

// ------------------------------------------------------------
// Drafts
// ------------------------------------------------------------

/** The synced template's current content hash, or null when the template is not synced. */
async function syncedContentHash(db: SupabaseClient, accountId: string, name: string, language: string): Promise<string | null> {
  const resolved = await resolveTemplateRow(db, accountId, name, language);
  return resolved.row && !resolved.malformed && resolved.row.language === language ? templateContentHash(resolved.row as never) : null;
}

export async function createCampaign(db: SupabaseClient, accountId: string, userId: string, body: unknown, now = new Date()): Promise<CampaignRow> {
  const input = parseCampaignInput(body, false) as CampaignInput;
  const hash = await syncedContentHash(db, accountId, input.template_name, input.template_language);
  const { data, error } = await db.from('sdc_campaigns').insert({
    account_id: accountId, name: input.name, status: 'draft', revision: 1, template_name: input.template_name,
    template_language: input.template_language, template_content_hash: hash, variables: input.variables,
    audience: input.audience, spend_limit_micros: input.spend_limit_micros, created_by: userId,
    created_at: iso(now), updated_at: iso(now),
  }).select(CAMPAIGN_COLUMNS).maybeSingle();
  if (error || !data) throw unavailable();
  console.info('[kareops] campaign draft created', { account: accountId, campaign: (data as Row).id, by: userId });
  return normalizeCampaign(data as Row);
}

const CLEARED_APPROVAL = {
  execution: null, approved_revision: null, approval_hash: null, audience_hash: null, approved_by: null, approved_at: null,
  eligible_count: null, exclusions: null, unit_micros: null, max_spend_micros: null, rate_card_ref: null, sender_phone_number_id: null,
};

/**
 * Any change to a draft, approved or scheduled campaign: a new revision, the approval cleared, the template
 * content re-bound from the synced row and the old recipient snapshot removed. Never once it has started.
 */
export async function editCampaign(db: SupabaseClient, accountId: string, userId: string, id: string, body: unknown, now = new Date()): Promise<CampaignRow> {
  const campaign = await loadCampaign(db, accountId, id);
  if (!EDITABLE_STATUSES.has(campaign.status)) throw new CampaignError('campaign_not_editable', 'A campaign that started can no longer be changed. Cancel it and create a new one.', 409);
  const input = parseCampaignInput(body, true);
  const name = input.template_name ?? campaign.template_name;
  const language = input.template_language ?? campaign.template_language;
  const hash = await syncedContentHash(db, accountId, name, language);
  const updated = await casUpdate(db, campaign, [...EDITABLE_STATUSES], {
    ...input, template_content_hash: hash, revision: campaign.revision + 1, status: 'draft', scheduled_at: null, ...CLEARED_APPROVAL,
  }, now);
  if (!updated) throw conflict();
  await db.from('sdc_campaign_recipients').delete().eq('campaign_id', id).eq('account_id', accountId).lt('revision', updated.revision).eq('state', 'queued');
  console.info('[kareops] campaign edited; approval cleared', { account: accountId, campaign: id, by: userId, revision: updated.revision });
  return updated;
}

export async function deleteDraft(db: SupabaseClient, accountId: string, id: string): Promise<void> {
  const campaign = await loadCampaign(db, accountId, id);
  if (campaign.status !== 'draft') throw new CampaignError('campaign_not_editable', 'Only a draft can be deleted. Cancel an approved campaign instead.', 409);
  await db.from('sdc_campaign_recipients').delete().eq('campaign_id', id).eq('account_id', accountId);
  const { data, error } = await db.from('sdc_campaigns').delete().eq('id', id).eq('account_id', accountId).eq('status', 'draft').eq('revision', campaign.revision).select('id').maybeSingle();
  if (error) throw unavailable();
  if (!data) throw conflict();
}

// ------------------------------------------------------------
// Preview and approval
// ------------------------------------------------------------

export interface Blocker { code: string; message: string }

export interface LivePricing { phoneNumberId: string; wabaId: string; unit: number; campaignLimit: number; rateCardRef: string; dailyRemaining: number; monthlyRemaining: number }

/** The operator-approved marketing ceiling and per-campaign maximum of the controlled live sender. */
export async function livePricing(db: SupabaseClient, accountId: string, env: Env = process.env): Promise<LivePricing | Blocker> {
  const sender = liveBudgetSender(accountId, env);
  if (!sender) return { code: 'sender_not_approved', message: 'No approved live sender is configured for this account.' };
  const [{ data: usage, error }, { data: approval, error: approvalError }] = await Promise.all([
    db.rpc('sdc_sender_budget_usage', { p_phone: sender.phoneNumberId, p_account: accountId }),
    db.from('sdc_sender_budget_approvals').select('rate_card_ref').eq('phone_number_id', sender.phoneNumberId).eq('account_id', accountId).maybeSingle(),
  ]);
  const row = (Array.isArray(usage) ? usage[0] : null) as Row | null;
  if (error || approvalError || !row || !approval) return { code: 'budget_unavailable', message: 'The sender budget approval could not be read.' };
  const unit = Number(row.marketing_ceiling ?? 0);
  const limit = Number(row.campaign_limit ?? 0);
  const features = Array.isArray(row.features) ? (row.features as string[]) : [];
  if (row.enabled !== true || !row.expires_at || Date.parse(String(row.expires_at)) <= Date.now() || row.waba_id !== sender.wabaId ||
      !features.includes('marketing_template') || !(unit > 0) || !(limit >= unit)) {
    return { code: 'marketing_pricing_not_approved', message: 'The operator has not approved marketing pricing, a per-campaign maximum and the marketing feature for this sender.' };
  }
  return {
    phoneNumberId: sender.phoneNumberId, wabaId: sender.wabaId, unit, campaignLimit: limit,
    rateCardRef: String((approval as Row).rate_card_ref ?? ''),
    dailyRemaining: Math.max(Number(row.daily_limit ?? 0) - Number(row.daily_used ?? 0), 0),
    monthlyRemaining: Math.max(Number(row.monthly_limit ?? 0) - Number(row.monthly_used ?? 0), 0),
  };
}

export interface CampaignPreview {
  campaign_id: string;
  revision: number;
  template: {
    name: string; language: string; category: string | null; status: string | null; header: string | null; body: string | null;
    footer: string | null; buttons: { type: string; text: string }[]; content_hash: string | null; variables_expected: number | null; rendered_body: string | null;
  };
  audience: { eligible_count: number; considered: number; exclusions: AudienceResult['exclusions']; audience_hash: string | null };
  spend: {
    execution: 'simulation' | 'live' | null; currency: 'INR'; unit_micros: number | null; max_spend_micros: number | null;
    spend_limit_micros: number | null; campaign_limit_micros: number | null; daily_remaining_micros: number | null;
    monthly_remaining_micros: number | null; rate_card_ref: string | null;
  };
  blockers: Blocker[];
}

interface Evaluation {
  preview: CampaignPreview;
  eligible: AudienceResult['eligible'];
  pricing: LivePricing | null;
}

async function evaluateCampaign(db: SupabaseClient, campaign: CampaignRow, env: Env, now: Date): Promise<Evaluation> {
  const blockers: Blocker[] = [];
  const deployment = marketingCampaignDeployment(env);
  if (!deployment.enabled) blockers.push({ code: 'campaigns_disabled', message: deployment.reason ?? 'Marketing campaigns are off.' });
  if (!(await clinicPolicyOptIn(db, campaign.account_id, 'marketingEnabled'))) {
    blockers.push({ code: 'marketing_disabled', message: 'Marketing is not switched on for this clinic (KareOps policy).' });
  }
  const settings = await loadCampaignSettings(db, campaign.account_id);
  if (!settings) throw unavailable('Campaign settings');

  const resolved = await resolveTemplateRow(db, campaign.account_id, campaign.template_name, campaign.template_language);
  const row = resolved.row && !resolved.malformed && resolved.row.language === campaign.template_language ? resolved.row : null;
  const currentHash = row ? templateContentHash(row as never) : null;
  let expected: number | null = null;
  try {
    expected = assertAllowlistedMarketingTemplate(row as never, campaign.template_language, env);
    assertUtilityTemplateParams(expected, campaign.variables);
  } catch (err) {
    blockers.push(err instanceof KareOpsPolicyError ? { code: err.code, message: err.message } : { code: 'template_not_allowed', message: 'The template cannot be used.' });
  }
  if (!currentHash || currentHash !== campaign.template_content_hash) {
    blockers.push({ code: 'template_changed', message: 'The synced template changed (or is missing) since this draft was saved. Save the draft again to review the current content.' });
  }

  let audience: AudienceResult = { eligible: [], exclusions: {}, considered: 0 };
  try {
    audience = await resolveCampaignAudience(db, campaign.account_id, campaign.audience, settings, { now, env, excludeCampaignId: campaign.id });
  } catch (err) {
    if (!(err instanceof CampaignError) || err.status === 503) throw err;
    blockers.push({ code: err.code, message: err.message });
  }
  const eligible = audience.eligible.length;
  if (eligible === 0) blockers.push({ code: 'audience_empty', message: 'No contact is eligible: each recipient needs explicit marketing consent, a WhatsApp opt-in and a test number.' });
  if (eligible > CAMPAIGN_LIMITS.maxRecipients) blockers.push({ code: 'audience_too_large', message: `At most ${CAMPAIGN_LIMITS.maxRecipients} recipients per campaign.` });

  const execution = deployment.execution;
  let pricing: LivePricing | null = null;
  let unit: number | null = execution === 'simulation' ? 0 : null;
  if (execution === 'live') {
    const priced = await livePricing(db, campaign.account_id, env);
    if ('code' in priced) blockers.push(priced);
    else { pricing = priced; unit = priced.unit; }
  }
  const max = unit == null ? null : unit * eligible;
  if (max != null && campaign.spend_limit_micros != null && max > campaign.spend_limit_micros) {
    blockers.push({ code: 'spend_limit_exceeded', message: 'The maximum spend is above this campaign\'s spending limit. Narrow the audience or raise the limit.' });
  }
  if (max != null && pricing && max > pricing.campaignLimit) {
    blockers.push({ code: 'campaign_limit_exceeded', message: 'The maximum spend is above the operator-approved per-campaign maximum.' });
  }

  const renderedBody = row?.body_text ? String(row.body_text).replace(/\{\{(\d+)\}\}/g, (_m, n: string) => campaign.variables[Number(n) - 1] ?? `{{${n}}}`) : null;
  const preview: CampaignPreview = {
    campaign_id: campaign.id,
    revision: campaign.revision,
    template: {
      name: campaign.template_name, language: campaign.template_language, category: row?.category ?? null, status: row?.status ?? null,
      header: String(row?.header_type ?? '').toLowerCase() === 'text' ? (row?.header_content ?? null) : null,
      body: row?.body_text ?? null, footer: row?.footer_text ?? null,
      buttons: (row?.buttons ?? []).map((button) => ({ type: String(button.type ?? ''), text: String(button.text ?? '') })),
      content_hash: currentHash, variables_expected: expected, rendered_body: renderedBody,
    },
    audience: {
      eligible_count: eligible, considered: audience.considered, exclusions: audience.exclusions,
      audience_hash: eligible ? audienceHash(campaign.audience, audience.eligible.map((entry) => entry.contact_id)) : null,
    },
    spend: {
      execution, currency: 'INR', unit_micros: unit, max_spend_micros: max, spend_limit_micros: campaign.spend_limit_micros,
      campaign_limit_micros: pricing?.campaignLimit ?? null, daily_remaining_micros: pricing?.dailyRemaining ?? null,
      monthly_remaining_micros: pricing?.monthlyRemaining ?? null, rate_card_ref: pricing?.rateCardRef ?? null,
    },
    blockers,
  };
  return { preview, eligible: audience.eligible, pricing };
}

export async function previewCampaign(db: SupabaseClient, accountId: string, id: string, env: Env = process.env, now = new Date()): Promise<CampaignPreview> {
  const campaign = await loadCampaign(db, accountId, id);
  return (await evaluateCampaign(db, campaign, env, now)).preview;
}

export interface ApprovalRequest { revision: number; template_content_hash: string; audience_hash: string; eligible_count: number; max_spend_micros: number }

function parseApproval(body: unknown): ApprovalRequest {
  const input = (body && typeof body === 'object' ? body : {}) as Row;
  const int = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (!int(input.revision) || typeof input.template_content_hash !== 'string' || typeof input.audience_hash !== 'string' ||
      !int(input.eligible_count) || !int(input.max_spend_micros)) {
    throw new CampaignError('bad_request', 'Approve the reviewed preview: revision, template_content_hash, audience_hash, eligible_count and max_spend_micros.');
  }
  return input as unknown as ApprovalRequest;
}

/**
 * Admin approval of exactly what the preview showed. Recomputes everything, refuses on any difference,
 * writes the recipient snapshot (one id and request key each) and binds it all into the approval hash.
 */
export async function approveCampaign(db: SupabaseClient, accountId: string, userId: string, id: string, body: unknown, env: Env = process.env, now = new Date()): Promise<CampaignRow> {
  const request = parseApproval(body);
  const campaign = await loadCampaign(db, accountId, id);
  if (campaign.status !== 'draft') throw new CampaignError('campaign_not_draft', 'Only a draft can be approved. Edit the campaign to approve it again.', 409);
  const { preview, eligible, pricing } = await evaluateCampaign(db, campaign, env, now);
  if (preview.blockers.length) throw new CampaignError(preview.blockers[0].code, preview.blockers[0].message, 409);
  if (request.revision !== campaign.revision || request.template_content_hash !== preview.template.content_hash ||
      request.audience_hash !== preview.audience.audience_hash || request.eligible_count !== preview.audience.eligible_count ||
      request.max_spend_micros !== preview.spend.max_spend_micros) {
    throw new CampaignError('preview_changed', 'The campaign, template, audience or price changed since your review. Review the preview again.', 409);
  }

  // The snapshot: replaces anything a failed earlier approval of this draft left behind.
  await db.from('sdc_campaign_recipients').delete().eq('campaign_id', id).eq('account_id', accountId);
  const rows = eligible.map((entry) => {
    const rid = randomUUID();
    return { id: rid, campaign_id: id, account_id: accountId, revision: campaign.revision, contact_id: entry.contact_id,
      phone_hash: entry.phone_hash, state: 'queued', request_key: recipientKey(id, rid), fence: 0, created_at: iso(now), updated_at: iso(now) };
  });
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await db.from('sdc_campaign_recipients').insert(rows.slice(i, i + 500));
    if (error) {
      await db.from('sdc_campaign_recipients').delete().eq('campaign_id', id).eq('account_id', accountId).eq('revision', campaign.revision);
      throw new CampaignError('campaign_changed', 'Another approval of this campaign is in progress. Reload it.', 409);
    }
  }

  const binding = {
    execution: preview.spend.execution, approved_revision: campaign.revision, audience_hash: preview.audience.audience_hash,
    eligible_count: preview.audience.eligible_count, unit_micros: preview.spend.unit_micros, max_spend_micros: preview.spend.max_spend_micros,
    rate_card_ref: pricing?.rateCardRef ?? null, sender_phone_number_id: pricing?.phoneNumberId ?? null,
  };
  const hash = approvalHash({ ...campaign, ...binding, template_content_hash: preview.template.content_hash });
  const approved = await casUpdate(db, campaign, ['draft'], {
    ...binding, status: 'approved', template_content_hash: preview.template.content_hash, approval_hash: hash,
    approved_by: userId, approved_at: iso(now), exclusions: preview.audience.exclusions,
  }, now);
  if (!approved) {
    await db.from('sdc_campaign_recipients').delete().in('id', rows.map((row) => row.id));
    throw conflict();
  }
  console.info('[kareops] campaign approved', {
    account: accountId, campaign: id, by: userId, revision: campaign.revision, recipients: rows.length,
    execution: binding.execution, max_spend_micros: binding.max_spend_micros,
  });
  return approved;
}

/** True while the stored approval still covers the campaign exactly as it is. */
export function approvalIntact(campaign: CampaignRow): boolean {
  return Boolean(campaign.approval_hash) && campaign.approved_revision === campaign.revision && approvalHash(campaign) === campaign.approval_hash;
}

/** The recipient snapshot still is the one approved (no row added, removed or moved). */
export async function snapshotIntact(db: SupabaseClient, campaign: CampaignRow): Promise<boolean> {
  const { data, error } = await db.from('sdc_campaign_recipients').select('contact_id, request_key, id')
    .eq('campaign_id', campaign.id).eq('account_id', campaign.account_id).eq('revision', campaign.revision).limit(CAMPAIGN_LIMITS.maxRecipients + 1);
  if (error || !data) return false;
  const rows = data as { contact_id: string | null; request_key: string; id: string }[];
  if (rows.length !== campaign.eligible_count || rows.some((row) => row.request_key !== recipientKey(campaign.id, row.id))) return false;
  // A contact deleted after approval (contact_id set null) keeps the snapshot intact; it is skipped at send.
  const ids = rows.map((row) => row.contact_id).filter((value): value is string => Boolean(value));
  if (ids.length === rows.length) return audienceHash(campaign.audience, ids) === campaign.audience_hash;
  return true;
}

// ------------------------------------------------------------
// Schedule, start, pause, resume, cancel
// ------------------------------------------------------------

export async function scheduleCampaign(db: SupabaseClient, accountId: string, userId: string, id: string, at: unknown, now = new Date()): Promise<CampaignRow> {
  const campaign = await loadCampaign(db, accountId, id);
  if (campaign.status !== 'approved' && campaign.status !== 'scheduled') throw new CampaignError('campaign_not_approved', 'Approve the campaign before scheduling it.', 409);
  if (!approvalIntact(campaign)) throw new CampaignError('approval_mismatch', 'The approval no longer matches this campaign. Edit and approve it again.', 409);
  const when = typeof at === 'string' ? Date.parse(at) : NaN;
  if (!Number.isFinite(when) || when < now.getTime() + CAMPAIGN_LIMITS.scheduleMinLeadMs || when > now.getTime() + CAMPAIGN_LIMITS.scheduleHorizonMs) {
    throw new CampaignError('bad_request', 'Schedule between one minute and seven days from now.');
  }
  const updated = await casUpdate(db, campaign, ['approved', 'scheduled'], { status: 'scheduled', scheduled_at: new Date(when).toISOString() }, now);
  if (!updated) throw conflict();
  console.info('[kareops] campaign scheduled', { account: accountId, campaign: id, by: userId });
  return updated;
}

/** Checks shared by start and resume. Returns the first blocker or null. */
async function startBlocker(db: SupabaseClient, campaign: CampaignRow, env: Env): Promise<Blocker | null> {
  const deployment = marketingCampaignDeployment(env);
  if (!deployment.enabled) return { code: 'campaigns_disabled', message: deployment.reason ?? 'Marketing campaigns are off.' };
  if (deployment.paused) return { code: 'campaigns_paused', message: 'Marketing campaigns are paused on this deployment (SDC_MARKETING_PAUSED).' };
  if (deployment.execution !== campaign.execution) return { code: 'execution_mode_changed', message: 'The deployment\'s campaign stage changed since approval. Edit and approve the campaign again.' };
  if (!(await clinicPolicyOptIn(db, campaign.account_id, 'marketingEnabled'))) return { code: 'marketing_disabled', message: 'Marketing is not switched on for this clinic.' };
  const settings = await loadCampaignSettings(db, campaign.account_id);
  if (!settings) return { code: 'controls_unverifiable', message: 'Campaign settings could not be read.' };
  if (settings.paused) return { code: 'account_paused', message: 'Campaigns are paused for this clinic. An admin can resume them in campaign settings.' };
  try { assertApprovedSegments(campaign.audience, settings); } catch { return { code: 'segment_not_approved', message: 'A segment of this campaign is no longer approved for marketing.' }; }
  if (!approvalIntact(campaign)) return { code: 'approval_mismatch', message: 'The approval no longer matches this campaign.' };
  if (await syncedContentHash(db, campaign.account_id, campaign.template_name, campaign.template_language) !== campaign.template_content_hash) {
    return { code: 'template_changed', message: 'The template changed since approval. Edit and approve the campaign again.' };
  }
  if (!(await snapshotIntact(db, campaign))) return { code: 'audience_changed', message: 'The approved recipient snapshot changed. Edit and approve the campaign again.' };
  return null;
}

/** Live: hold the approved maximum spend against the sender-wide budget before anything can be sent. */
async function holdBudget(db: SupabaseClient, campaign: CampaignRow, env: Env): Promise<Blocker | null> {
  if (campaign.execution !== 'live') return null;
  const sender = liveBudgetSender(campaign.account_id, env);
  if (!sender || sender.phoneNumberId !== campaign.sender_phone_number_id) return { code: 'sender_changed', message: 'The approved live sender changed. Edit and approve the campaign again.' };
  const { data, error } = await db.rpc('sdc_reserve_campaign_hold', {
    p_phone: sender.phoneNumberId, p_waba: sender.wabaId, p_account: campaign.account_id, p_campaign: campaign.id,
    p_micros: campaign.max_spend_micros, p_unit: campaign.unit_micros,
  });
  if (error || data !== true) {
    return { code: 'budget_refused', message: 'The sender budget could not hold this campaign\'s maximum spend (operator approval, marketing ceiling, per-campaign maximum or daily and monthly caps). Nothing was sent.' };
  }
  return null;
}

export async function releaseBudgetHold(db: SupabaseClient, campaign: CampaignRow, reason: 'completed' | 'cancelled'): Promise<void> {
  if (campaign.execution !== 'live') return;
  const { error } = await db.rpc('sdc_release_campaign_hold', { p_campaign: campaign.id, p_account: campaign.account_id, p_reason: reason });
  if (error) console.warn('[kareops] campaign budget hold release unavailable:', error.code ?? 'unknown');
}

/**
 * approved|scheduled|paused → running. The admin's "start now", the scheduler at the due time and resume
 * all come here. A blocker on a scheduled start pauses the campaign with its reason rather than retrying.
 */
export async function startCampaign(db: SupabaseClient, campaign: CampaignRow, actor: string, env: Env = process.env, now = new Date()): Promise<CampaignRow> {
  const from: CampaignStatus[] = actor === 'scheduler' ? ['scheduled'] : ['approved', 'scheduled', 'paused'];
  if (!from.includes(campaign.status)) throw new CampaignError('campaign_not_startable', 'This campaign cannot be started now.', 409);
  const blocker = (await startBlocker(db, campaign, env)) ?? (await holdBudget(db, campaign, env));
  if (blocker) {
    if (actor === 'scheduler') await pauseWithReason(db, campaign, ['scheduled'], blocker.code, now);
    throw new CampaignError(blocker.code, blocker.message, 409);
  }
  const running = await casUpdate(db, campaign, from, {
    status: 'running', started_at: campaign.started_at ?? iso(now), paused_at: null, pause_reason: null,
  }, now);
  if (!running) {
    const current = await loadCampaign(db, campaign.account_id, campaign.id).catch(() => null);
    if (current && (current.status === 'cancelled' || current.status === 'completed')) await releaseBudgetHold(db, current, 'cancelled');
    throw conflict();
  }
  console.info('[kareops] campaign running', { account: campaign.account_id, campaign: campaign.id, by: actor, execution: campaign.execution });
  return running;
}

export async function pauseWithReason(db: SupabaseClient, campaign: CampaignRow, from: readonly CampaignStatus[], reason: string, now = new Date()): Promise<CampaignRow | null> {
  const paused = await casUpdate(db, campaign, from, { status: 'paused', paused_at: iso(now), pause_reason: reason.slice(0, 60) }, now, false);
  if (paused) console.warn('[kareops] campaign paused', { account: campaign.account_id, campaign: campaign.id, reason });
  return paused;
}

export async function pauseCampaign(db: SupabaseClient, accountId: string, userId: string, id: string, now = new Date()): Promise<CampaignRow> {
  const campaign = await loadCampaign(db, accountId, id);
  if (campaign.status !== 'running' && campaign.status !== 'scheduled') throw new CampaignError('campaign_not_running', 'Only a running or scheduled campaign can be paused.', 409);
  const paused = await pauseWithReason(db, campaign, ['running', 'scheduled'], 'operator', now);
  if (!paused) throw conflict();
  console.info('[kareops] campaign paused by staff', { account: accountId, campaign: id, by: userId });
  return paused;
}

/** paused → running (or back to scheduled when it never started and its time is still ahead). */
export async function resumeCampaign(db: SupabaseClient, accountId: string, userId: string, id: string, env: Env = process.env, now = new Date()): Promise<CampaignRow> {
  const campaign = await loadCampaign(db, accountId, id);
  if (campaign.status !== 'paused') throw new CampaignError('campaign_not_paused', 'Only a paused campaign can be resumed.', 409);
  if (!campaign.started_at && campaign.scheduled_at && Date.parse(campaign.scheduled_at) > now.getTime()) {
    const blocker = await startBlocker(db, campaign, env);
    if (blocker) throw new CampaignError(blocker.code, blocker.message, 409);
    const scheduled = await casUpdate(db, campaign, ['paused'], { status: 'scheduled', paused_at: null, pause_reason: null }, now);
    if (!scheduled) throw conflict();
    return scheduled;
  }
  return startCampaign(db, campaign, `user:${userId}`, env, now);
}

export async function cancelCampaign(db: SupabaseClient, accountId: string, userId: string, id: string, now = new Date()): Promise<CampaignRow> {
  const campaign = await loadCampaign(db, accountId, id);
  if (!ACTIVE_STATUSES.has(campaign.status)) throw new CampaignError('campaign_not_active', 'Only an approved, scheduled, running or paused campaign can be cancelled. Delete a draft instead.', 409);
  const cancelled = await casUpdate(db, campaign, [...ACTIVE_STATUSES], { status: 'cancelled', cancelled_at: iso(now), end_reason: 'operator' }, now, false);
  if (!cancelled) throw conflict();
  // Queued recipients never send; one already being sent finishes and is recorded (the live budget refuses
  // any submission of a campaign that is no longer running).
  await db.from('sdc_campaign_recipients').update({ state: 'cancelled', reason: 'campaign_cancelled', finished_at: iso(now), updated_at: iso(now) })
    .eq('campaign_id', id).eq('account_id', accountId).eq('state', 'queued');
  await releaseBudgetHold(db, cancelled, 'cancelled');
  console.info('[kareops] campaign cancelled', { account: accountId, campaign: id, by: userId });
  return cancelled;
}

// ------------------------------------------------------------
// Detail view: progress and budget
// ------------------------------------------------------------

export interface CampaignBudget {
  execution: 'simulation' | 'live' | null;
  currency: 'INR';
  max_spend_micros: number | null;
  held_micros: number;
  hold_active: boolean;
  hold_released_reason: string | null;
  reserved_micros: number;
  settled_micros: number;
  remaining_micros: number;
  unconfirmed_attempts: number;
}

export type CampaignProgress = Record<RecipientState, number> & { total: number; reasons: Record<string, number> };

/** Recipient counts by state, and skipped / failed / unknown / cancelled counts by reason. No contact data. */
export async function campaignProgress(db: SupabaseClient, campaign: CampaignRow): Promise<CampaignProgress> {
  const counts = Object.fromEntries(RECIPIENT_STATES.map((state) => [state, 0])) as Record<RecipientState, number>;
  const reasons: Record<string, number> = {};
  if (campaign.approved_revision == null) return { ...counts, total: 0, reasons };
  const { data, error } = await db.from('sdc_campaign_recipients').select('state, reason').eq('campaign_id', campaign.id)
    .eq('account_id', campaign.account_id).eq('revision', campaign.approved_revision).limit(CAMPAIGN_LIMITS.maxRecipients + 1);
  if (error) throw unavailable();
  for (const row of (data ?? []) as { state: RecipientState; reason: string | null }[]) {
    counts[row.state] = (counts[row.state] ?? 0) + 1;
    if (row.reason) reasons[row.reason] = (reasons[row.reason] ?? 0) + 1;
  }
  return { ...counts, total: (data ?? []).length, reasons };
}

export async function campaignBudget(db: SupabaseClient, campaign: CampaignRow): Promise<CampaignBudget> {
  const base: CampaignBudget = {
    execution: campaign.execution, currency: 'INR', max_spend_micros: campaign.max_spend_micros, held_micros: 0, hold_active: false,
    hold_released_reason: null, reserved_micros: 0, settled_micros: 0, remaining_micros: 0, unconfirmed_attempts: 0,
  };
  if (campaign.execution !== 'live') return base;
  const [{ data: hold, error: holdError }, { data: attempts, error: attemptError }] = await Promise.all([
    db.from('sdc_campaign_budget_holds').select('held_micros, released_at, release_reason').eq('campaign_id', campaign.id).eq('account_id', campaign.account_id).maybeSingle(),
    db.from('sdc_sender_budget_attempts').select('reserved_micros, settled_micros, released_at, accepted_at, delivered_at')
      .eq('campaign_id', campaign.id).eq('account_id', campaign.account_id).limit(CAMPAIGN_LIMITS.maxRecipients + 1),
  ]);
  if (holdError || attemptError) throw unavailable('The campaign budget');
  const open = ((attempts ?? []) as Row[]).filter((row) => !row.released_at);
  const reserved = open.filter((row) => row.settled_micros == null).reduce((sum, row) => sum + Number(row.reserved_micros), 0);
  const settled = open.filter((row) => row.settled_micros != null).reduce((sum, row) => sum + Number(row.settled_micros), 0);
  const committed = open.reduce((sum, row) => sum + Number(row.reserved_micros), 0);
  const held = hold ? Number((hold as Row).held_micros) : 0;
  const active = Boolean(hold) && !(hold as Row).released_at;
  return {
    ...base, held_micros: held, hold_active: active, hold_released_reason: (hold as Row | null)?.release_reason as string | null ?? null,
    reserved_micros: reserved, settled_micros: settled, remaining_micros: active ? Math.max(held - committed, 0) : 0,
    unconfirmed_attempts: open.filter((row) => !row.accepted_at && !row.delivered_at && row.settled_micros == null).length,
  };
}
