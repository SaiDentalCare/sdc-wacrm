// ============================================================
// KareOps Connect (SDC Phase 9H) — guarded marketing campaigns: limits, input validation and approval binding.
//
// A campaign is a draft until an admin approves the exact template (name, language, synced content hash),
// the static variable values, the audience snapshot (deduplicated, eligible recipients with ids and request
// keys) and the maximum spend. The approval hash binds all of them; any edit bumps the revision and clears
// the approval, so a changed campaign needs renewed approval. Server-side only.
// ============================================================

import { createHash } from 'node:crypto';

export const CAMPAIGN_LIMITS = Object.freeze({
  maxRecipients: 1000,
  recipientsPerPass: 10,
  campaignsPerPass: 3,
  sendIntervalMs: 500,
  passDeadlineMs: 20_000,
  recipientLeaseMs: 120_000,
  dispatchLeaseMs: 90_000,
  scheduleHorizonMs: 7 * 86_400_000,
  scheduleMinLeadMs: 60_000,
  variablesMax: 10,
  segmentTagsMax: 50,
  candidatesMax: 5000,
});

export type CampaignStatus = 'draft' | 'approved' | 'scheduled' | 'running' | 'paused' | 'completed' | 'cancelled';
export type RecipientState = 'queued' | 'sending' | 'submitted' | 'delivered' | 'read' | 'failed' | 'skipped' | 'unknown' | 'cancelled';
export type CampaignExecutionStage = 'simulation' | 'live';

export const RECIPIENT_STATES: readonly RecipientState[] = ['queued', 'sending', 'submitted', 'delivered', 'read', 'failed', 'skipped', 'unknown', 'cancelled'];
/** Recipients that were (or may have been) sent: they count towards the cross-campaign frequency cap. */
export const FREQUENCY_STATES: readonly RecipientState[] = ['sending', 'submitted', 'delivered', 'read', 'unknown'];
export const EDITABLE_STATUSES: ReadonlySet<CampaignStatus> = new Set(['draft', 'approved', 'scheduled']);
export const ACTIVE_STATUSES: ReadonlySet<CampaignStatus> = new Set(['approved', 'scheduled', 'running', 'paused']);

export interface CampaignAudience {
  type: 'all' | 'tags';
  /** Admin-approved, non-clinical segment tags (any of them). Required for `tags`. */
  tag_ids: string[];
  /** Admin-approved segment tags whose contacts are left out. */
  exclude_tag_ids: string[];
}

export interface CampaignRow {
  id: string;
  account_id: string;
  name: string;
  status: CampaignStatus;
  revision: number;
  template_name: string;
  template_language: string;
  template_content_hash: string | null;
  variables: string[];
  audience: CampaignAudience;
  spend_limit_micros: number | null;
  scheduled_at: string | null;
  execution: CampaignExecutionStage | null;
  approved_revision: number | null;
  approval_hash: string | null;
  audience_hash: string | null;
  approved_by: string | null;
  approved_at: string | null;
  eligible_count: number | null;
  exclusions: Record<string, number> | null;
  unit_micros: number | null;
  max_spend_micros: number | null;
  rate_card_ref: string | null;
  sender_phone_number_id: string | null;
  started_at: string | null;
  paused_at: string | null;
  pause_reason: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  end_reason: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export const CAMPAIGN_COLUMNS = 'id, account_id, name, status, revision, template_name, template_language, template_content_hash, variables, audience, spend_limit_micros, scheduled_at, execution, approved_revision, approval_hash, audience_hash, approved_by, approved_at, eligible_count, exclusions, unit_micros, max_spend_micros, rate_card_ref, sender_phone_number_id, started_at, paused_at, pause_reason, completed_at, cancelled_at, end_reason, created_by, created_at, updated_at';

/** Bigint columns may arrive as strings; jsonb defaults may be missing in older rows. */
export function normalizeCampaign(row: Record<string, unknown>): CampaignRow {
  const num = (value: unknown) => (value == null ? null : Number(value));
  const audience = (row.audience ?? {}) as Partial<CampaignAudience>;
  return {
    ...(row as unknown as CampaignRow),
    revision: Number(row.revision),
    variables: Array.isArray(row.variables) ? (row.variables as unknown[]).map(String) : [],
    audience: {
      type: audience.type === 'tags' ? 'tags' : 'all',
      tag_ids: Array.isArray(audience.tag_ids) ? audience.tag_ids.map(String) : [],
      exclude_tag_ids: Array.isArray(audience.exclude_tag_ids) ? audience.exclude_tag_ids.map(String) : [],
    },
    spend_limit_micros: num(row.spend_limit_micros),
    approved_revision: num(row.approved_revision),
    eligible_count: num(row.eligible_count),
    unit_micros: num(row.unit_micros),
    max_spend_micros: num(row.max_spend_micros),
  };
}

export class CampaignError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'CampaignError';
    this.code = code;
    this.status = status;
  }
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
const TEMPLATE_LANGUAGE = /^[a-z]{2,3}(_[A-Z]{2})?$/;
export const CONTENT_HASH = /^[a-f0-9]{64}$/;
const MAX_SPEND_LIMIT = 100_000_000_000;

function uuidList(value: unknown, field: string): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > CAMPAIGN_LIMITS.segmentTagsMax || value.some((id) => typeof id !== 'string' || !UUID.test(id))) {
    throw new CampaignError('invalid_audience', `${field} must be a list of up to ${CAMPAIGN_LIMITS.segmentTagsMax} segment ids.`);
  }
  return [...new Set((value as string[]).map((id) => id.toLowerCase()))];
}

export function parseAudience(value: unknown): CampaignAudience {
  const input = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const type = input.type === 'tags' ? 'tags' : input.type === undefined || input.type === 'all' ? 'all' : null;
  if (!type) throw new CampaignError('invalid_audience', 'The audience is all marketing-consented contacts or approved segments.');
  const tagIds = uuidList(input.tag_ids, 'tag_ids');
  const excludeIds = uuidList(input.exclude_tag_ids, 'exclude_tag_ids');
  if (type === 'tags' && tagIds.length === 0) throw new CampaignError('invalid_audience', 'Choose at least one approved segment.');
  if (type === 'all' && tagIds.length) throw new CampaignError('invalid_audience', 'An all-contacts audience takes no segment list.');
  if (tagIds.some((id) => excludeIds.includes(id))) throw new CampaignError('invalid_audience', 'A segment cannot be both included and excluded.');
  return { type, tag_ids: tagIds.sort(), exclude_tag_ids: excludeIds.sort() };
}

export interface CampaignInput {
  name: string;
  template_name: string;
  template_language: string;
  variables: string[];
  audience: CampaignAudience;
  spend_limit_micros: number | null;
}

/** The content hash is never taken from a request: the server binds the synced row on every save. */
const FIELDS = ['name', 'template_name', 'template_language', 'variables', 'audience', 'spend_limit_micros'] as const;

/** Create (all fields) or edit (any of them). Unknown fields are refused rather than ignored. */
export function parseCampaignInput(body: unknown, partial: boolean): Partial<CampaignInput> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new CampaignError('bad_request', 'Request body must be a JSON object.');
  const input = body as Record<string, unknown>;
  const unknown = Object.keys(input).filter((key) => !(FIELDS as readonly string[]).includes(key));
  if (unknown.length) throw new CampaignError('bad_request', `Unknown field: ${unknown[0].slice(0, 40)}.`);
  const out: Partial<CampaignInput> = {};
  const has = (key: string) => Object.hasOwn(input, key);
  if (!partial || has('name')) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 120 || /[\n\r\t]/.test(name)) throw new CampaignError('bad_request', 'The campaign name is required (up to 120 characters, one line).');
    out.name = name;
  }
  if (!partial || has('template_name') || has('template_language')) {
    if (typeof input.template_name !== 'string' || !TEMPLATE_NAME.test(input.template_name) ||
        typeof input.template_language !== 'string' || !TEMPLATE_LANGUAGE.test(input.template_language)) {
      throw new CampaignError('bad_request', 'Choose a synced template and its exact language.');
    }
    out.template_name = input.template_name;
    out.template_language = input.template_language;
  }
  if (!partial || has('variables')) {
    const values = input.variables ?? [];
    if (!Array.isArray(values) || values.length > CAMPAIGN_LIMITS.variablesMax || values.some((value) => typeof value !== 'string' || value.length > 200)) {
      throw new CampaignError('bad_request', `variables is a list of up to ${CAMPAIGN_LIMITS.variablesMax} static values.`);
    }
    out.variables = (values as string[]).map((value) => value.trim());
  }
  if (!partial || has('audience')) out.audience = parseAudience(input.audience);
  if (!partial || has('spend_limit_micros')) {
    const limit = input.spend_limit_micros ?? null;
    if (limit !== null && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SPEND_LIMIT)) {
      throw new CampaignError('bad_request', 'spend_limit_micros is a whole number of INR micros (1 rupee = 1,000,000).');
    }
    out.spend_limit_micros = limit as number | null;
  }
  return out;
}

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** The approved audience snapshot: its definition and exactly which contacts it holds. */
export function audienceHash(audience: CampaignAudience, contactIds: readonly string[]): string {
  return sha256(['sdc9h.audience.v1', audience.type, audience.tag_ids, audience.exclude_tag_ids, [...contactIds].sort()]);
}

export interface ApprovalBinding {
  id: string; account_id: string; revision: number; template_name: string; template_language: string;
  template_content_hash: string | null; variables: string[]; audience_hash: string | null; eligible_count: number | null;
  unit_micros: number | null; max_spend_micros: number | null; spend_limit_micros: number | null;
  execution: CampaignExecutionStage | null; sender_phone_number_id: string | null; rate_card_ref: string | null;
}

/** Everything an approval covers. Recomputed before every dispatch pass; a mismatch pauses the campaign. */
export function approvalHash(c: ApprovalBinding): string {
  return sha256(['sdc9h.approval.v1', c.id, c.account_id, c.revision, c.template_name, c.template_language, c.template_content_hash,
    c.variables, c.audience_hash, c.eligible_count, c.unit_micros, c.max_spend_micros, c.spend_limit_micros, c.execution,
    c.sender_phone_number_id, c.rate_card_ref]);
}

/** Binds a recipient to the number approved for it (the frequency cap also covers contacts sharing it). */
export const phoneHash = (digits: string) => createHash('sha256').update(`sdc9h.phone:${digits}`).digest('hex');

/** The recipient's single request key: one reservation, one sender-budget attempt, never a second send. */
export const recipientKey = (campaignId: string, recipientId: string) => `sdcm:${campaignId}:${recipientId}`;

/**
 * Conservative screen for segment tags: a tag whose name suggests clinical, treatment or health
 * information can never be approved for marketing. Admin approval of each segment is still required.
 */
const CLINICAL = /\b(treat|treatment|diagnos|clinical|medical|health|disease|patient record|prescription|medication|allerg|diabet|pregnan|surgery|surgical|extraction|root ?canal|rct|implant|ortho|braces|aligner|crown|bridge|denture|filling|scaling|periodont|gum disease|caries|cavity|x-?ray|opg|cbct|biopsy|infection|pain|swelling|wisdom|bleeding|hiv|hepatitis|cancer|oncolog|cardiac|blood|insurance claim)/i;
export const isClinicalTagName = (name: string) => CLINICAL.test(name);
