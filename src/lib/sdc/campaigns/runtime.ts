// ============================================================
// KareOps Connect (SDC Phase 9H) — campaign dispatch: a bounded, restartable pass. No resident worker.
//
//   drainCampaigns  called by Dental's one-shot maintenance command (POST /api/v1/campaign-runs/drain) and
//                   the existing cron route. Starts due scheduled campaigns, then dispatches running ones:
//                   at most CAMPAIGN_LIMITS.recipientsPerPass recipients per campaign, one send every
//                   sendIntervalMs, stopping at the pass deadline.
//   Concurrency     one dispatcher per account at a time (a fenced lease on sdc_campaign_settings), and a
//                   fenced compare-and-set claim per recipient. A recipient whose lease expired is recovered
//                   through its idempotency reservation: sent → submitted, failed → may send, anything
//                   uncertain → unknown, never resent.
//   Every send      re-reads the deployment switches, the campaign (status, approval), the clinic opt-in and
//                   pause, then the recipient's consent, opt-outs, segment, test-number and frequency cap, and
//                   finally goes through the guarded send core (marketing template, content hash, Meta's
//                   current definition, campaign budget hold at the chokepoint).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { claimSend, executeReserved, hashMaterial, loadReservation, type SentResult } from '@/lib/sdc/idempotency';
import { marketingCampaignDeployment } from '@/lib/sdc/marketing-templates';
import { clinicPolicyOptIn } from '@/lib/sdc/policy';
import { templateContentHash } from '@/lib/sdc/utility-templates';
import { resolveConversationForContact } from '@/lib/whatsapp/resolve-conversation';
import { sendMessageToConversation, type SendMessageParams, type SendMessageResult } from '@/lib/whatsapp/send-message';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';

import { KareOpsPolicyError } from '@/lib/sdc/policy';

import { assertApprovedSegments, recipientExclusion, type CampaignSettingsView } from './audience';
import { approvalIntact, loadCampaignSettings, pauseWithReason, releaseBudgetHold, startCampaign } from './lifecycle';
import { CAMPAIGN_COLUMNS, CAMPAIGN_LIMITS, CampaignError, normalizeCampaign, type CampaignRow, type RecipientState } from './model';

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

export type CampaignSender = (db: SupabaseClient, accountId: string, params: SendMessageParams) => Promise<SendMessageResult>;

export interface CampaignDrainOptions {
  accountId?: string;
  now?: () => Date;
  deadline?: number;
  owner?: string;
  env?: Env;
  /** Tests inject a mocked send core; production always uses sendMessageToConversation. */
  send?: CampaignSender;
  sleep?: (ms: number) => Promise<void>;
}

export interface CampaignDrainResult {
  started: number;
  start_refused: number;
  dispatched: number;
  submitted: number;
  skipped: number;
  failed: number;
  unknown: number;
  paused: number;
  completed: number;
  busy: number;
}

const iso = (date: Date) => date.toISOString();

interface RecipientRow {
  id: string; campaign_id: string; account_id: string; revision: number; contact_id: string | null; phone_hash: string;
  state: RecipientState; request_key: string; fence: number; lease_expires_at: string | null;
}
const RECIPIENT_COLUMNS = 'id, campaign_id, account_id, revision, contact_id, phone_hash, state, request_key, fence, lease_expires_at';

// ------------------------------------------------------------
// Account dispatch lease
// ------------------------------------------------------------

export async function acquireDispatchLease(db: SupabaseClient, accountId: string, owner: string, now: Date): Promise<number | null> {
  await db.from('sdc_campaign_settings').upsert({ account_id: accountId }, { onConflict: 'account_id', ignoreDuplicates: true });
  const { data, error } = await db.from('sdc_campaign_settings').select('dispatch_until, dispatch_fence').eq('account_id', accountId).maybeSingle();
  if (error || !data) return null;
  const row = data as { dispatch_until: string | null; dispatch_fence: number };
  if (row.dispatch_until && Date.parse(row.dispatch_until) > now.getTime()) return null;
  const fence = Number(row.dispatch_fence ?? 0) + 1;
  const { data: won } = await db.from('sdc_campaign_settings')
    .update({ dispatch_owner: owner, dispatch_until: iso(new Date(now.getTime() + CAMPAIGN_LIMITS.dispatchLeaseMs)), dispatch_fence: fence })
    .eq('account_id', accountId).eq('dispatch_fence', fence - 1).select('dispatch_fence').maybeSingle();
  return won ? fence : null;
}

export async function releaseDispatchLease(db: SupabaseClient, accountId: string, owner: string, fence: number): Promise<void> {
  await db.from('sdc_campaign_settings').update({ dispatch_owner: null, dispatch_until: null })
    .eq('account_id', accountId).eq('dispatch_fence', fence).eq('dispatch_owner', owner);
}

// ------------------------------------------------------------
// Recipient claims and outcomes
// ------------------------------------------------------------

async function claimRecipient(db: SupabaseClient, recipient: RecipientRow, owner: string, now: Date): Promise<RecipientRow | null> {
  const { data } = await db.from('sdc_campaign_recipients')
    .update({ state: 'sending', fence: recipient.fence + 1, lease_owner: owner, claimed_at: iso(now), updated_at: iso(now),
      lease_expires_at: iso(new Date(now.getTime() + CAMPAIGN_LIMITS.recipientLeaseMs)) })
    .eq('id', recipient.id).eq('fence', recipient.fence).eq('state', recipient.state)
    .select(RECIPIENT_COLUMNS).maybeSingle();
  return (data as RecipientRow | null) ?? null;
}

/** Fenced: a dispatcher that lost the claim cannot overwrite the recipient. */
async function settleRecipient(db: SupabaseClient, recipient: RecipientRow, state: RecipientState, now: Date, extra: Row = {}): Promise<boolean> {
  const terminal = state !== 'queued';
  const { data } = await db.from('sdc_campaign_recipients')
    .update({ state, lease_owner: null, lease_expires_at: null, updated_at: iso(now), ...(terminal ? { finished_at: iso(now) } : { claimed_at: null }), ...extra })
    .eq('id', recipient.id).eq('fence', recipient.fence).eq('state', 'sending').select('id').maybeSingle();
  if (!data) console.warn('[kareops] campaign recipient outcome not recorded (claim lost)', { recipient: recipient.id });
  return Boolean(data);
}

/** Codes that mean the campaign's gates closed (nothing was sent): requeue the recipient and pause. */
const PAUSING: Record<string, string> = {
  template_changed: 'template_changed',
  template_not_allowed: 'template_not_allowed',
  testing_template_not_allowed: 'template_not_allowed',
  template_params_invalid: 'template_not_allowed',
  testing_message_not_allowed: 'send_refused',
  paid_message_blocked: 'send_refused',
  marketing_disabled: 'marketing_disabled',
};
/** Transient: requeue and end this pass without pausing. */
const TRANSIENT = new Set(['consent_unavailable', 'unavailable', 'audience_unavailable', 'rate_limited']);
const SKIPPING: Record<string, string> = {
  contact_opted_out: 'whatsapp_opted_out',
  marketing_consent_required: 'no_marketing_consent',
  testing_recipient_not_allowed: 'not_test_recipient',
};
const reasonCode = (code: string) => (/^[a-z_]{1,60}$/.test(code) ? code : 'send_failed');

type Step = { kind: 'next'; sent: boolean } | { kind: 'stop' };

interface Ctx {
  db: SupabaseClient; env: Env; now: () => Date; deadline: number; owner: string; send: CampaignSender;
  sleep: (ms: number) => Promise<void>; result: CampaignDrainResult;
}

/** The campaign as it is now, and whether it still runs under the same approval. */
async function currentCampaign(ctx: Ctx, campaign: CampaignRow): Promise<{ row: CampaignRow | null; running: boolean }> {
  const { data } = await ctx.db.from('sdc_campaigns').select(CAMPAIGN_COLUMNS).eq('id', campaign.id).eq('account_id', campaign.account_id).maybeSingle();
  const row = data ? normalizeCampaign(data as Row) : null;
  const running = Boolean(row && row.status === 'running' && row.approval_hash === campaign.approval_hash && row.revision === campaign.revision);
  return { row, running };
}

async function recordSent(ctx: Ctx, recipient: RecipientRow, ids: Partial<SentResult>) {
  const now = ctx.now();
  ctx.result.submitted += 1;
  await settleRecipient(ctx.db, recipient, 'submitted', now, { submitted_at: iso(now), message_id: ids.message_id ?? null, whatsapp_message_id: ids.whatsapp_message_id ?? null });
}
async function recordUnknown(ctx: Ctx, recipient: RecipientRow) {
  ctx.result.unknown += 1;
  await settleRecipient(ctx.db, recipient, 'unknown', ctx.now(), { reason: 'outcome_unknown' });
}
async function recordFailed(ctx: Ctx, recipient: RecipientRow, code: string) {
  ctx.result.failed += 1;
  await settleRecipient(ctx.db, recipient, 'failed', ctx.now(), { reason: reasonCode(code) });
}
async function recordSkipped(ctx: Ctx, recipient: RecipientRow, reason: string) {
  ctx.result.skipped += 1;
  await settleRecipient(ctx.db, recipient, 'skipped', ctx.now(), { reason });
}
const requeue = (ctx: Ctx, recipient: RecipientRow) => settleRecipient(ctx.db, recipient, 'queued', ctx.now());

/** Settles a reservation this pass will not use as definitely not sent, so a later claim may take it again. */
const abandon = (ctx: Ctx, reservation: Parameters<typeof executeReserved>[1]) => executeReserved(ctx.db, reservation, async () => {
  throw new KareOpsPolicyError('testing_message_not_allowed', 'Campaign recipient released before sending.');
});

async function dispatchRecipient(ctx: Ctx, campaign: CampaignRow, candidate: RecipientRow, settings: CampaignSettingsView): Promise<Step> {
  const recovered = candidate.state === 'sending';
  const recipient = await claimRecipient(ctx.db, candidate, ctx.owner, ctx.now());
  if (!recipient) return { kind: 'next', sent: false };
  const key = recipient.request_key;
  const requestHash = hashMaterial({ kind: 'campaign_recipient', campaign: campaign.id, recipient: recipient.id, approval: campaign.approval_hash });

  // A recovered recipient may already have been sent: its reservation decides first, and it is never resent
  // unless the reservation records a definite failure.
  if (recovered) {
    const existing = await loadReservation(ctx.db, campaign.account_id, key).catch(() => undefined);
    if (existing === undefined) return { kind: 'stop' };
    if (existing && existing.status !== 'failed') {
      const replay = await claimSend(ctx.db, campaign.account_id, key, requestHash).catch(() => null);
      if (!replay) return { kind: 'stop' };
      if (replay.kind === 'claimed') await abandon(ctx, replay.reservation);
      else {
        if (replay.replay.kind === 'sent') await recordSent(ctx, recipient, replay.replay.result);
        else await recordUnknown(ctx, recipient);
        return { kind: 'next', sent: false };
      }
    }
  }

  // Cancellation, pause, a changed approval or a closed switch since the pass began: give it back unsent.
  const deployment = marketingCampaignDeployment(ctx.env);
  const current = await currentCampaign(ctx, campaign);
  if (!current.running || !deployment.enabled || deployment.paused) {
    if (current.row?.status === 'cancelled') {
      await settleRecipient(ctx.db, recipient, 'cancelled', ctx.now(), { reason: 'campaign_cancelled' });
    } else await requeue(ctx, recipient);
    return { kind: 'stop' };
  }

  if (!recipient.contact_id) {
    await recordSkipped(ctx, recipient, 'contact_missing');
    return { kind: 'next', sent: false };
  }
  let exclusion: string | null;
  try {
    exclusion = await recipientExclusion(ctx.db, campaign.account_id, { contact_id: recipient.contact_id, phone_hash: recipient.phone_hash }, campaign.audience, settings, {
      now: ctx.now(), env: ctx.env, campaignId: campaign.id,
    });
  } catch {
    await requeue(ctx, recipient);
    return { kind: 'stop' };
  }
  if (exclusion) {
    await recordSkipped(ctx, recipient, exclusion);
    return { kind: 'next', sent: false };
  }

  // Resolved before the reservation: a failure here is definitely not a send.
  let conversationId: string;
  try {
    conversationId = (await resolveConversationForContact(ctx.db, campaign.account_id, recipient.contact_id)).id;
  } catch {
    await requeue(ctx, recipient);
    return { kind: 'stop' };
  }

  const claimed = await claimSend(ctx.db, campaign.account_id, key, requestHash).catch(() => null);
  if (!claimed) {
    await requeue(ctx, recipient);
    return { kind: 'stop' };
  }
  if (claimed.kind === 'replay') {
    if (claimed.replay.kind === 'sent') await recordSent(ctx, recipient, claimed.replay.result);
    else if (claimed.replay.code === 'idempotency_in_progress' || claimed.replay.code === 'outcome_unknown') await recordUnknown(ctx, recipient);
    else await recordFailed(ctx, recipient, claimed.replay.code);
    return { kind: 'next', sent: false };
  }

  ctx.result.dispatched += 1;
  const contactId = recipient.contact_id;
  const outcome = await executeReserved(ctx.db, claimed.reservation, async (track): Promise<SentResult> => {
    track({ conversationId, contactId });
    const sent = await ctx.send(ctx.db, campaign.account_id, {
      conversationId, messageType: 'template', templateName: campaign.template_name,
      templateLanguage: campaign.template_language, templateParams: campaign.variables,
      templateContentHash: campaign.template_content_hash, clientReference: key,
      hostedSource: 'campaign', campaignId: campaign.id,
    });
    return { message_id: sent.messageId, whatsapp_message_id: sent.whatsappMessageId, conversation_id: conversationId, contact_id: contactId, contact_created: false };
  });
  if (outcome.kind === 'sent') {
    await recordSent(ctx, recipient, outcome.result);
    return { kind: 'next', sent: true };
  }
  if (outcome.kind === 'sent_unpersisted') {
    const stored = await loadReservation(ctx.db, campaign.account_id, key).catch(() => null);
    await recordSent(ctx, recipient, { whatsapp_message_id: stored?.whatsapp_message_id ?? null });
    return { kind: 'next', sent: true };
  }
  if (outcome.kind === 'unknown') {
    await recordUnknown(ctx, recipient);
    return { kind: 'next', sent: true };
  }
  if (SKIPPING[outcome.code]) {
    await recordSkipped(ctx, recipient, SKIPPING[outcome.code]);
    return { kind: 'next', sent: false };
  }
  if (PAUSING[outcome.code] || TRANSIENT.has(outcome.code)) {
    // Definitely not sent: the reservation is `failed` and may be claimed again once the cause is fixed.
    await requeue(ctx, recipient);
    if (PAUSING[outcome.code] && await pauseWithReason(ctx.db, campaign, ['running'], PAUSING[outcome.code], ctx.now())) ctx.result.paused += 1;
    return { kind: 'stop' };
  }
  await recordFailed(ctx, recipient, outcome.code === 'meta_error' ? 'meta_rejected' : outcome.code);
  return { kind: 'next', sent: true };
}

// ------------------------------------------------------------
// Campaign pass
// ------------------------------------------------------------

/** Campaign-level gates, re-read at the start of every pass. Returns a pause reason, 'skip' or null. */
async function campaignGate(ctx: Ctx, campaign: CampaignRow): Promise<string | null> {
  const deployment = marketingCampaignDeployment(ctx.env);
  if (!deployment.enabled || deployment.paused) return 'skip';
  if (deployment.execution !== campaign.execution) return 'execution_mode_changed';
  if (!(await clinicPolicyOptIn(ctx.db, campaign.account_id, 'marketingEnabled'))) return 'marketing_disabled';
  if (!approvalIntact(campaign)) return 'approval_mismatch';
  const resolved = await resolveTemplateRow(ctx.db, campaign.account_id, campaign.template_name, campaign.template_language);
  const row = resolved.row && !resolved.malformed && resolved.row.language === campaign.template_language ? resolved.row : null;
  if (!row || templateContentHash(row as never) !== campaign.template_content_hash) return 'template_changed';
  return null;
}

async function finishIfDone(ctx: Ctx, campaign: CampaignRow): Promise<void> {
  const { count, error } = await ctx.db.from('sdc_campaign_recipients').select('id', { count: 'exact', head: true })
    .eq('campaign_id', campaign.id).eq('account_id', campaign.account_id).eq('revision', campaign.revision).in('state', ['queued', 'sending']);
  if (error || (count ?? 1) > 0) return;
  const now = ctx.now();
  const { data } = await ctx.db.from('sdc_campaigns').update({ status: 'completed', completed_at: iso(now), end_reason: 'completed', updated_at: iso(now) })
    .eq('id', campaign.id).eq('account_id', campaign.account_id).eq('status', 'running').select(CAMPAIGN_COLUMNS).maybeSingle();
  if (!data) return;
  ctx.result.completed += 1;
  await releaseBudgetHold(ctx.db, normalizeCampaign(data as Row), 'completed');
  console.info('[kareops] campaign completed', { account: campaign.account_id, campaign: campaign.id });
}

async function dispatchCampaign(ctx: Ctx, campaign: CampaignRow): Promise<void> {
  const gate = await campaignGate(ctx, campaign);
  if (gate === 'skip') return;
  if (gate) {
    if (await pauseWithReason(ctx.db, campaign, ['running'], gate, ctx.now())) ctx.result.paused += 1;
    return;
  }
  const settings = await loadCampaignSettings(ctx.db, campaign.account_id);
  if (!settings || settings.paused) return;
  try { assertApprovedSegments(campaign.audience, settings); } catch {
    if (await pauseWithReason(ctx.db, campaign, ['running'], 'segment_not_approved', ctx.now())) ctx.result.paused += 1;
    return;
  }

  const nowIso = iso(ctx.now());
  const base = () => ctx.db.from('sdc_campaign_recipients').select(RECIPIENT_COLUMNS)
    .eq('campaign_id', campaign.id).eq('account_id', campaign.account_id).eq('revision', campaign.revision);
  const [stale, queued] = await Promise.all([
    base().eq('state', 'sending').lt('lease_expires_at', nowIso).limit(CAMPAIGN_LIMITS.recipientsPerPass),
    base().eq('state', 'queued').order('created_at', { ascending: true }).order('id', { ascending: true }).limit(CAMPAIGN_LIMITS.recipientsPerPass),
  ]);
  if (stale.error || queued.error) return;
  const work = [...((stale.data ?? []) as RecipientRow[]), ...((queued.data ?? []) as RecipientRow[])].slice(0, CAMPAIGN_LIMITS.recipientsPerPass);

  let sentBefore = false;
  for (const candidate of work) {
    if (ctx.now().getTime() >= ctx.deadline) return;
    if (sentBefore) await ctx.sleep(CAMPAIGN_LIMITS.sendIntervalMs);
    const step = await dispatchRecipient(ctx, campaign, candidate, settings);
    if (step.kind === 'stop') return;
    sentBefore = step.sent;
  }
  await finishIfDone(ctx, campaign);
}

export async function drainCampaigns(db: SupabaseClient, options: CampaignDrainOptions = {}): Promise<CampaignDrainResult | { disabled: true; reason: string }> {
  const env = options.env ?? process.env;
  const deployment = marketingCampaignDeployment(env);
  if (!deployment.enabled) return { disabled: true, reason: deployment.reason ?? 'Marketing campaigns are off.' };
  if (deployment.paused) return { disabled: true, reason: 'Marketing campaigns are paused on this deployment (SDC_MARKETING_PAUSED).' };
  const clock = options.now ?? (() => new Date());
  const ctx: Ctx = {
    db, env, now: clock, deadline: options.deadline ?? clock().getTime() + CAMPAIGN_LIMITS.passDeadlineMs,
    owner: options.owner ?? `campaign-${Math.random().toString(36).slice(2, 10)}`,
    send: options.send ?? sendMessageToConversation,
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    result: { started: 0, start_refused: 0, dispatched: 0, submitted: 0, skipped: 0, failed: 0, unknown: 0, paused: 0, completed: 0, busy: 0 },
  };
  // Due scheduled campaigns start here (a refused start pauses the campaign with its reason).
  let dueQuery = db.from('sdc_campaigns').select(CAMPAIGN_COLUMNS).eq('status', 'scheduled').lte('scheduled_at', iso(clock()));
  if (options.accountId) dueQuery = dueQuery.eq('account_id', options.accountId);
  const { data: due } = await dueQuery.order('scheduled_at', { ascending: true }).limit(CAMPAIGN_LIMITS.campaignsPerPass);
  for (const row of (due ?? []) as Row[]) {
    try {
      await startCampaign(db, normalizeCampaign(row), 'scheduler', env, clock());
      ctx.result.started += 1;
    } catch (err) {
      if (err instanceof CampaignError) ctx.result.start_refused += 1;
      else console.error('[kareops] scheduled campaign start failed:', err instanceof Error ? err.name : 'unknown');
    }
  }

  let runningQuery = db.from('sdc_campaigns').select(CAMPAIGN_COLUMNS).eq('status', 'running');
  if (options.accountId) runningQuery = runningQuery.eq('account_id', options.accountId);
  const { data: running } = await runningQuery.order('started_at', { ascending: true }).limit(CAMPAIGN_LIMITS.campaignsPerPass);
  const byAccount = new Map<string, CampaignRow[]>();
  for (const row of (running ?? []) as Row[]) {
    const campaign = normalizeCampaign(row);
    byAccount.set(campaign.account_id, [...(byAccount.get(campaign.account_id) ?? []), campaign]);
  }
  for (const [accountId, campaigns] of byAccount) {
    if (clock().getTime() >= ctx.deadline) break;
    const fence = await acquireDispatchLease(db, accountId, ctx.owner, clock());
    if (fence == null) { ctx.result.busy += 1; continue; }
    try {
      for (const campaign of campaigns) {
        if (clock().getTime() >= ctx.deadline) break;
        await dispatchCampaign(ctx, campaign);
      }
    } finally {
      await releaseDispatchLease(db, accountId, ctx.owner, fence);
    }
  }
  return ctx.result;
}

// ------------------------------------------------------------
// Delivery status mirror (webhook and acceptance simulation)
// ------------------------------------------------------------

const ADVANCE: Record<string, { state: RecipientState; from: RecipientState[]; column: string | null }> = {
  delivered: { state: 'delivered', from: ['submitted'], column: 'delivered_at' },
  read: { state: 'read', from: ['submitted', 'delivered'], column: 'read_at' },
  failed: { state: 'failed', from: ['submitted'], column: null },
};

/** Monotonic: delivered never overwrites read, and nothing moves a skipped, unknown or cancelled recipient. */
export async function applyCampaignRecipientStatus(db: SupabaseClient, accountId: string, update: { wamid: string; status: string; at: string }): Promise<void> {
  const step = ADVANCE[update.status];
  if (!step || !update.wamid) return;
  const at = Number.isFinite(Date.parse(update.at)) ? update.at : new Date().toISOString();
  const { error } = await db.from('sdc_campaign_recipients')
    .update({ state: step.state, updated_at: new Date().toISOString(), ...(step.column ? { [step.column]: at } : { reason: 'meta_failed', finished_at: at }) })
    .eq('account_id', accountId).eq('whatsapp_message_id', update.wamid).in('state', step.from);
  if (error) console.warn('[kareops] campaign recipient status not mirrored:', error.code ?? 'unknown');
}
