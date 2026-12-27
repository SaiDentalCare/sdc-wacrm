// ============================================================
// KareOps Connect (SDC Phase 9E) — durable workflow runtime.
//
// Hosted development only (SDC_WORKFLOW_AUTOMATION=enabled). The upstream automation and Flow engines never
// run on an SDC deployment (automationSuspended), so a published workflow is the only automation owner.
//
//   ingestEvent   one idempotent event row per (account, event_key, trigger); one run per (workflow, event);
//                 at most one active run per (workflow, contact); bounded per contact and per account.
//   drainRuns     bounded pass: claims due runs by compare-and-set on `fence` (a lease), executes at most
//                 RUN_LIMITS.stepsPerPass nodes per run before the deadline, persists after every node with
//                 the fence (a worker that lost its lease stops at its next write). An expired lease is
//                 claimable again: that is restart recovery, and it never resends (see sends below).
//   sends         go through the existing idempotent reservation (`sdca:<run>:<node>` in sdc_send_reservations)
//                 and the shared send core (consent, opt-in, test recipients, the 23-hour window, utility
//                 template allowlist and content hash, Meta revalidation, the sender budget). An ambiguous
//                 outcome marks the run `unknown`; it is never resubmitted.
//   ownership     an inbound-triggered message to a welcome-eligible contact claims the same atomic period
//                 guard as the built-in welcome (sdc_send_reservations `sdcw-guard:`), so at most one of them
//                 answers. Dental appointment reminders are never workflow triggers.
//   loops         tag events chain at most MAX_DEPTH deep; run step and message caps; per-contact and
//                 per-account rate limits.
//
// Nothing here logs message text, phone numbers or tokens; history keeps node ids and codes only.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { claimSend, executeReserved, hashMaterial, type SentResult } from '@/lib/sdc/idempotency';
import { hostedWorkflowAutomation } from '@/lib/sdc/testing-mode';
import { claimWelcomePeriod, welcomeAutomationEnabled } from '@/lib/sdc/welcome';
import { sendMessageToConversation, SendMessageError } from '@/lib/whatsapp/send-message';
import { addContactTagIfAbsent, removeContactTag } from '@/lib/contacts/tag-write';
import {
  MESSAGING, RUN_LIMITS, evaluateCondition, renderText, triggerMatches,
  type Program, type ProgramNode, type WorkflowTrigger,
} from './program';

type Row = Record<string, unknown>;
type Env = Record<string, string | undefined>;

export const MAX_DEPTH = 3;
export const LEASE_MS = 120_000;
export const RATE = Object.freeze({ perContactDay: 3, perAccountHour: 200 });
const HISTORY_MAX = 60;
const ACTIVE = ['queued', 'running', 'waiting'];
const INBOUND_TRIGGERS: ReadonlySet<string> = new Set(['new_message_received', 'keyword_match', 'first_inbound_message']);

export function workflowRuntimeEnabled(env: Env = process.env): boolean {
  return hostedWorkflowAutomation(env);
}

export interface EventFactsStored {
  /** messages.id of the inbound message (read again for conditions; the text is not copied). */
  message_id?: string;
  tag_id?: string;
  dental_event?: string;
  /** Present only when the inbound message is welcome-eligible and the welcome automation is on. */
  welcome_anchor?: string;
  /** Opaque Dental reference (keyed hash), never an id. */
  appointment_ref?: string;
}

export interface WorkflowEventInput {
  accountId: string;
  eventKey: string;
  source: 'inbound' | 'dental' | 'tag';
  triggerTypes: WorkflowTrigger[];
  contactId: string;
  conversationId: string | null;
  occurredAt: string;
  depth?: number;
  facts: EventFactsStored;
  /** Used for keyword matching at intake only; never stored. */
  messageText?: string;
}

export type IngestOutcome =
  | { status: 'disabled' | 'paused' | 'depth_exceeded' | 'unavailable' }
  | { status: 'ingested'; queued: string[]; skipped: { automation_id: string; reason: string }[] };

const nowIso = (now: Date) => now.toISOString();
const isUnique = (error: { code?: string } | null | undefined) => error?.code === '23505';

export async function accountPaused(db: SupabaseClient, accountId: string): Promise<boolean | undefined> {
  const { data, error } = await db.from('sdc_workflow_controls').select('paused').eq('account_id', accountId).maybeSingle();
  if (error) return undefined;
  return (data as Row | null)?.paused === true;
}

async function currentVersions(db: SupabaseClient, accountId: string, triggerType: string) {
  const { data: automations, error } = await db.from('automations').select('id')
    .eq('account_id', accountId).eq('trigger_type', triggerType).eq('is_active', true);
  if (error) return null;
  const ids = ((automations as Row[] | null) ?? []).map(row => String(row.id));
  if (!ids.length) return [];
  const { data: versions, error: versionError } = await db.from('sdc_workflow_versions').select('id, automation_id, definition')
    .eq('account_id', accountId).eq('status', 'published').in('automation_id', ids);
  if (versionError) return null;
  return ((versions as Row[] | null) ?? []).map(row => ({ id: String(row.id), automationId: String(row.automation_id), program: row.definition as Program }));
}

async function recentRuns(db: SupabaseClient, filter: Row, since: Date): Promise<number | null> {
  // Runs that actually executed (skipped rows are history, not load).
  let query = db.from('sdc_workflow_runs').select('id', { count: 'exact', head: true }).gte('created_at', nowIso(since)).neq('status', 'skipped');
  for (const [key, value] of Object.entries(filter)) query = query.eq(key, value as string);
  const { count, error } = await query;
  return error ? null : count ?? 0;
}

/** Record an event and create its runs. Idempotent: the same event key never creates a second run. */
export async function ingestEvent(db: SupabaseClient, input: WorkflowEventInput, options: { now?: Date; env?: Env } = {}): Promise<IngestOutcome> {
  const now = options.now ?? new Date();
  if (!workflowRuntimeEnabled(options.env)) return { status: 'disabled' };
  const depth = input.depth ?? 0;
  if (depth > MAX_DEPTH) return { status: 'depth_exceeded' };
  const paused = await accountPaused(db, input.accountId);
  if (paused === undefined) return { status: 'unavailable' };
  if (paused) return { status: 'paused' };

  const queued: string[] = [];
  const skipped: { automation_id: string; reason: string }[] = [];
  for (const triggerType of input.triggerTypes) {
    const versions = await currentVersions(db, input.accountId, triggerType);
    if (versions === null) return { status: 'unavailable' };
    const matching = versions.filter(v => triggerMatches(v.program.trigger, triggerType, {
      message_text: input.messageText, tag_id: input.facts.tag_id, dental_event: input.facts.dental_event,
    }));
    if (!matching.length) continue;

    let eventId: string | null = null;
    const { data: inserted, error } = await db.from('sdc_workflow_events').insert({
      account_id: input.accountId, event_key: input.eventKey, source: input.source, trigger_type: triggerType,
      contact_id: input.contactId, conversation_id: input.conversationId, depth, facts: input.facts, occurred_at: input.occurredAt,
    }).select('id').maybeSingle();
    if (inserted) eventId = String((inserted as Row).id);
    else if (isUnique(error)) {
      const { data: existing } = await db.from('sdc_workflow_events').select('id').eq('account_id', input.accountId)
        .eq('event_key', input.eventKey).eq('trigger_type', triggerType).maybeSingle();
      eventId = existing ? String((existing as Row).id) : null;
    }
    if (!eventId) return { status: 'unavailable' };

    const accountRecent = await recentRuns(db, { account_id: input.accountId }, new Date(now.getTime() - 3_600_000));
    for (const version of matching) {
      const contactRecent = await recentRuns(db, { automation_id: version.automationId, contact_id: input.contactId }, new Date(now.getTime() - 86_400_000));
      const delay = version.program.trigger.type === 'dental_event' ? (version.program.trigger.delay_minutes ?? 0) * 60_000 : 0;
      const base = {
        account_id: input.accountId, automation_id: version.automationId, version_id: version.id, event_id: eventId,
        contact_id: input.contactId, conversation_id: input.conversationId, cursor: version.program.entry,
        run_at: nowIso(new Date(Math.max(now.getTime(), Date.parse(input.occurredAt) + delay))),
      };
      const reason = accountRecent === null || contactRecent === null ? 'rate_unverifiable'
        : accountRecent >= RATE.perAccountHour ? 'account_rate_limited'
        : contactRecent >= RATE.perContactDay ? 'contact_rate_limited' : null;
      const insertRun = (row: Row) => db.from('sdc_workflow_runs').insert(row).select('id').maybeSingle();
      if (reason) {
        await insertRun({ ...base, status: 'skipped', end_reason: reason, ended_at: nowIso(now) });
        skipped.push({ automation_id: version.automationId, reason });
        continue;
      }
      const { data: run, error: runError } = await insertRun({ ...base, status: 'queued' });
      if (run) { queued.push(String((run as Row).id)); continue; }
      if (!isUnique(runError)) { skipped.push({ automation_id: version.automationId, reason: 'unavailable' }); continue; }
      // The same event already created this workflow's run (a replay), or another run of this workflow is
      // still active for the contact: the latter is recorded as skipped (the event row has its own id).
      const { data: same } = await db.from('sdc_workflow_runs').select('id').eq('automation_id', version.automationId).eq('event_id', eventId).maybeSingle();
      if (same) { skipped.push({ automation_id: version.automationId, reason: 'duplicate_event' }); continue; }
      await insertRun({ ...base, status: 'skipped', end_reason: 'already_running', ended_at: nowIso(now) });
      skipped.push({ automation_id: version.automationId, reason: 'already_running' });
    }
  }
  return { status: 'ingested', queued, skipped };
}

// ------------------------------------------------------------
// Drain
// ------------------------------------------------------------

export interface DrainOptions {
  accountId?: string;
  runIds?: string[];
  limit?: number;
  deadline?: number;
  owner?: string;
  now?: () => Date;
  env?: Env;
}

export interface DrainResult { claimed: number; completed: number; waiting: number; failed: number; unknown: number; cancelled: number; deferred: number }

interface RunRow {
  id: string; account_id: string; automation_id: string; version_id: string; event_id: string;
  contact_id: string | null; conversation_id: string | null; status: string; cursor: string | null;
  run_at: string; lease_expires_at: string | null; fence: number; steps_executed: number; messages_sent: number;
  history: Row[]; created_at: string;
}

const RUN_COLUMNS = 'id, account_id, automation_id, version_id, event_id, contact_id, conversation_id, status, cursor, run_at, lease_expires_at, fence, steps_executed, messages_sent, history, created_at';

async function dueRuns(db: SupabaseClient, options: DrainOptions, now: Date): Promise<RunRow[]> {
  const limit = Math.min(Math.max(options.limit ?? 10, 1), 25);
  let ready = db.from('sdc_workflow_runs').select(RUN_COLUMNS).in('status', ['queued', 'waiting']).lte('run_at', nowIso(now));
  let stale = db.from('sdc_workflow_runs').select(RUN_COLUMNS).eq('status', 'running').lt('lease_expires_at', nowIso(now));
  if (options.accountId) { ready = ready.eq('account_id', options.accountId); stale = stale.eq('account_id', options.accountId); }
  if (options.runIds?.length) { ready = ready.in('id', options.runIds); stale = stale.in('id', options.runIds); }
  const [a, b] = await Promise.all([ready.order('run_at', { ascending: true }).limit(limit), stale.order('run_at', { ascending: true }).limit(limit)]);
  const rows = [...((b.data as RunRow[] | null) ?? []), ...((a.data as RunRow[] | null) ?? [])];
  return rows.slice(0, limit);
}

/** Compare-and-set claim. Returns the claimed row (with its new fence) or null when another worker won. */
async function claim(db: SupabaseClient, run: RunRow, owner: string, now: Date): Promise<RunRow | null> {
  const { data } = await db.from('sdc_workflow_runs')
    .update({ status: 'running', lease_owner: owner, lease_expires_at: nowIso(new Date(now.getTime() + LEASE_MS)), fence: run.fence + 1, updated_at: nowIso(now) })
    .eq('id', run.id).eq('fence', run.fence).eq('status', run.status)
    .select(RUN_COLUMNS).maybeSingle();
  return (data as RunRow | null) ?? null;
}

export async function drainRuns(db: SupabaseClient, options: DrainOptions = {}): Promise<DrainResult | { disabled: true }> {
  if (!workflowRuntimeEnabled(options.env)) return { disabled: true };
  const clock = options.now ?? (() => new Date());
  const deadline = options.deadline ?? clock().getTime() + 20_000;
  const owner = options.owner ?? `pass-${Math.random().toString(36).slice(2, 10)}`;
  const result: DrainResult = { claimed: 0, completed: 0, waiting: 0, failed: 0, unknown: 0, cancelled: 0, deferred: 0 };
  for (const candidate of await dueRuns(db, options, clock())) {
    if (clock().getTime() >= deadline) break;
    const run = await claim(db, candidate, owner, clock());
    if (!run) continue;
    result.claimed += 1;
    const status = await executeRun(db, run, { deadline, now: clock, env: options.env });
    if (status === 'completed' || status === 'skipped') result.completed += 1;
    else if (status === 'waiting') result.waiting += 1;
    else if (status === 'failed') result.failed += 1;
    else if (status === 'unknown') result.unknown += 1;
    else if (status === 'cancelled') result.cancelled += 1;
    else result.deferred += 1;
  }
  return result;
}

// ------------------------------------------------------------
// Execution
// ------------------------------------------------------------

type Step = { outcome: 'next'; next: string | null; detail?: string; sent?: boolean }
  | { outcome: 'wait'; next: string | null; minutes: number }
  | { outcome: 'stop'; status: 'failed' | 'unknown' | 'cancelled'; code: string };

interface Ctx {
  db: SupabaseClient; run: RunRow; program: Program; event: Row; now: () => Date; env?: Env;
  contact: Row | null; conversationId: string | null;
}

async function persist(db: SupabaseClient, run: RunRow, patch: Row, now: Date): Promise<boolean> {
  const { data } = await db.from('sdc_workflow_runs').update({ ...patch, updated_at: nowIso(now) })
    .eq('id', run.id).eq('fence', run.fence).eq('status', 'running').select('id').maybeSingle();
  return Boolean(data);
}

function entry(node: string | null, type: string, outcome: string, code: string | null, now: Date): Row {
  return { node, type, outcome, ...(code ? { code } : {}), at: nowIso(now) };
}

async function finish(ctx: Ctx, status: 'completed' | 'failed' | 'unknown' | 'cancelled' | 'skipped', reason: string | null, history: Row[], counts: Row = {}): Promise<string> {
  const now = ctx.now();
  await persist(ctx.db, ctx.run, {
    status, end_reason: reason, ended_at: nowIso(now), lease_owner: null, lease_expires_at: null,
    history: history.slice(-HISTORY_MAX), ...counts,
  }, now);
  return status;
}

export async function executeRun(db: SupabaseClient, run: RunRow, options: { deadline: number; now: () => Date; env?: Env }): Promise<string> {
  const history = Array.isArray(run.history) ? [...run.history] : [];
  const base: Ctx = { db, run, program: { format: 1, trigger: { type: 'new_message_received' }, entry: null, nodes: {} }, event: {}, now: options.now, env: options.env, contact: null, conversationId: run.conversation_id };
  const stop = (status: 'failed' | 'cancelled' | 'unknown', code: string) => {
    history.push(entry(run.cursor, 'run', status, code, options.now()));
    return finish(base, status, code, history);
  };

  // Revalidated on every claim: deployment switch, account pause, workflow enabled, version still runnable,
  // contact and conversation still in this account.
  if (!workflowRuntimeEnabled(options.env)) return stop('cancelled', 'workflow_switch_off');
  const paused = await accountPaused(db, run.account_id);
  if (paused !== false) return stop('cancelled', paused ? 'account_paused' : 'controls_unverifiable');
  const [{ data: automation }, { data: version }, { data: event }] = await Promise.all([
    db.from('automations').select('id, is_active').eq('id', run.automation_id).eq('account_id', run.account_id).maybeSingle(),
    db.from('sdc_workflow_versions').select('id, status, definition').eq('id', run.version_id).eq('account_id', run.account_id).maybeSingle(),
    db.from('sdc_workflow_events').select('id, trigger_type, depth, facts, occurred_at').eq('id', run.event_id).eq('account_id', run.account_id).maybeSingle(),
  ]);
  if (!automation || (automation as Row).is_active !== true) return stop('cancelled', 'workflow_disabled');
  if (!version || (version as Row).status === 'retired') return stop('cancelled', 'workflow_retired');
  if (!event) return stop('failed', 'event_missing');
  const ctx: Ctx = { ...base, program: (version as Row).definition as Program, event: event as Row };
  if (run.contact_id) {
    const { data: contact } = await db.from('contacts').select('id, name, email, company').eq('id', run.contact_id).eq('account_id', run.account_id).maybeSingle();
    if (!contact) return stop('cancelled', 'contact_not_in_account');
    ctx.contact = contact as Row;
  } else return stop('failed', 'contact_required');

  let cursor = run.cursor;
  let steps = run.steps_executed;
  let sent = run.messages_sent;
  let executedThisPass = 0;
  while (cursor) {
    const now = options.now();
    if (steps >= RUN_LIMITS.steps) return stop('failed', 'step_limit');
    if (executedThisPass >= RUN_LIMITS.stepsPerPass || now.getTime() >= options.deadline) {
      // Bounded pass: hand the run back as due now; the next pass continues from the persisted cursor.
      await persist(db, run, { status: 'queued', run_at: nowIso(now), cursor, lease_owner: null, lease_expires_at: null, history: history.slice(-HISTORY_MAX) }, now);
      return 'deferred';
    }
    const node = ctx.program.nodes[cursor];
    if (!node) return stop('failed', 'node_missing');
    if (MESSAGING.has(node.type) && sent >= RUN_LIMITS.messages) return stop('failed', 'message_limit');
    let step: Step;
    try {
      step = await runNode(ctx, cursor, node);
    } catch (err) {
      const code = err instanceof SendMessageError ? err.code : 'step_error';
      step = { outcome: 'stop', status: 'failed', code };
    }
    steps += 1;
    executedThisPass += 1;
    const after = options.now();
    if (step.outcome === 'stop') {
      history.push(entry(cursor, node.type, step.status, step.code, after));
      return finish(ctx, step.status, step.code, history, { steps_executed: steps, messages_sent: sent, cursor });
    }
    if (step.outcome === 'next' && step.sent) sent += 1;
    history.push(entry(cursor, node.type, step.outcome === 'wait' ? 'waiting' : step.detail ?? 'done', null, after));
    if (step.outcome === 'wait') {
      // A trailing wait has nothing to resume: the run is complete.
      if (!step.next) return finish(ctx, 'completed', null, history, { steps_executed: steps, messages_sent: sent, cursor: null });
      const ok = await persist(db, run, {
        status: 'waiting', cursor: step.next, run_at: nowIso(new Date(after.getTime() + step.minutes * 60_000)),
        steps_executed: steps, messages_sent: sent, lease_owner: null, lease_expires_at: null, history: history.slice(-HISTORY_MAX),
      }, after);
      if (!ok) return 'lost';
      return 'waiting';
    }
    cursor = step.next;
    // Every node's effect is recorded before the next one runs; a lost lease stops here.
    const ok = await persist(db, run, {
      cursor, steps_executed: steps, messages_sent: sent, history: history.slice(-HISTORY_MAX),
      lease_expires_at: nowIso(new Date(after.getTime() + LEASE_MS)),
    }, after);
    if (!ok) return 'lost';
  }
  return finish(ctx, 'completed', null, history, { steps_executed: steps, messages_sent: sent, cursor: null });
}

async function conversationFor(ctx: Ctx): Promise<string | null> {
  if (ctx.conversationId) {
    const { data } = await ctx.db.from('conversations').select('id').eq('id', ctx.conversationId).eq('account_id', ctx.run.account_id)
      .eq('contact_id', ctx.run.contact_id as string).maybeSingle();
    return data ? String((data as Row).id) : null;
  }
  const { data } = await ctx.db.from('conversations').select('id').eq('account_id', ctx.run.account_id).eq('contact_id', ctx.run.contact_id as string).maybeSingle();
  return data ? String((data as Row).id) : null;
}

async function conditionFacts(ctx: Ctx) {
  const facts = (ctx.event.facts ?? {}) as EventFactsStored;
  const [{ data: tagRows }, message] = await Promise.all([
    ctx.db.from('contact_tags').select('tag_id').eq('contact_id', ctx.run.contact_id as string),
    facts.message_id && ctx.run.conversation_id
      ? ctx.db.from('messages').select('content_text').eq('id', facts.message_id).eq('conversation_id', ctx.run.conversation_id).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  return {
    tags: new Set(((tagRows as Row[] | null) ?? []).map(row => String(row.tag_id))),
    contact: ctx.contact ?? {},
    message_text: typeof (message.data as Row | null)?.content_text === 'string' ? String((message.data as Row).content_text) : '',
    now: ctx.now(),
  };
}

/** One messaging node, under its own idempotent reservation. */
async function send(ctx: Ctx, nodeKey: string, node: Extract<ProgramNode, { type: 'send_text' | 'send_template' | 'send_flow' }>): Promise<Step> {
  // Revalidated immediately before every message: a pause or a disabled workflow stops a run in progress.
  if (!workflowRuntimeEnabled(ctx.env)) return { outcome: 'stop', status: 'cancelled', code: 'workflow_switch_off' };
  const [paused, { data: automation }] = await Promise.all([
    accountPaused(ctx.db, ctx.run.account_id),
    ctx.db.from('automations').select('is_active').eq('id', ctx.run.automation_id).eq('account_id', ctx.run.account_id).maybeSingle(),
  ]);
  if (paused !== false) return { outcome: 'stop', status: 'cancelled', code: paused ? 'account_paused' : 'controls_unverifiable' };
  if ((automation as Row | null)?.is_active !== true) return { outcome: 'stop', status: 'cancelled', code: 'workflow_disabled' };
  const conversationId = await conversationFor(ctx);
  if (!conversationId) return { outcome: 'stop', status: 'failed', code: 'no_conversation' };
  const facts = (ctx.event.facts ?? {}) as EventFactsStored;
  const key = `sdca:${ctx.run.id}:${nodeKey}`;

  // Built-in ownership: a welcome-eligible inbound message gets at most one automated answer.
  if (facts.welcome_anchor && INBOUND_TRIGGERS.has(String(ctx.event.trigger_type)) && welcomeAutomationEnabled(ctx.env)) {
    const guard = await claimWelcomePeriod(ctx.db, { accountId: ctx.run.account_id, conversationId, anchor: facts.welcome_anchor, callerKey: `sdca:${ctx.run.id}` });
    if (guard === 'taken') return { outcome: 'next', next: node.next, detail: 'skipped_owned_by_welcome' };
    if (guard === 'unavailable') return { outcome: 'stop', status: 'failed', code: 'ownership_unverifiable' };
  }

  if (node.type === 'send_flow') {
    const { sendFlowToConversation } = await import('@/lib/sdc/meta-flows/send');
    const result = await sendFlowToConversation(ctx.db, { accountId: ctx.run.account_id, conversationId, flowKind: node.flow_kind, requestKey: key, env: ctx.env });
    if (result.kind === 'sent') return { outcome: 'next', next: node.next, detail: result.replayed ? 'already_sent' : 'sent', sent: true };
    if (result.kind === 'unknown') return { outcome: 'stop', status: 'unknown', code: 'outcome_unknown' };
    return { outcome: 'stop', status: 'failed', code: result.code };
  }

  const material = node.type === 'send_text'
    ? { kind: 'workflow_text', run: ctx.run.id, node: nodeKey }
    : { kind: 'workflow_template', run: ctx.run.id, node: nodeKey, template: node.template_name, language: node.language, hash: node.content_hash };
  const claimed = await claimSend(ctx.db, ctx.run.account_id, key, hashMaterial(material));
  if (claimed.kind === 'replay') {
    const replay = claimed.replay;
    if (replay.kind === 'sent') return { outcome: 'next', next: node.next, detail: 'already_sent', sent: true };
    if (replay.code === 'idempotency_in_progress' || replay.code === 'outcome_unknown') return { outcome: 'stop', status: 'unknown', code: 'outcome_unknown' };
    return { outcome: 'stop', status: 'failed', code: replay.code };
  }
  const contact = ctx.contact ?? {};
  const outcome = await executeReserved(ctx.db, claimed.reservation, async (track): Promise<SentResult> => {
    track({ conversationId, contactId: ctx.run.contact_id });
    const result = await sendMessageToConversation(ctx.db, ctx.run.account_id, node.type === 'send_text'
      ? { conversationId, messageType: 'text', contentText: renderText(node.text, contact), clientReference: key, hostedSource: 'workflow' }
      : {
          conversationId, messageType: 'template', templateName: node.template_name, templateLanguage: node.language,
          templateParams: node.params.map(value => value === '{{contact.first_name}}' ? renderText(value, contact) : value),
          templateContentHash: node.content_hash, clientReference: key, hostedSource: 'workflow',
        });
    return { message_id: result.messageId, whatsapp_message_id: result.whatsappMessageId, conversation_id: conversationId, contact_id: ctx.run.contact_id, contact_created: false };
  });
  if (outcome.kind === 'sent' || outcome.kind === 'sent_unpersisted') return { outcome: 'next', next: node.next, detail: 'sent', sent: true };
  if (outcome.kind === 'unknown') return { outcome: 'stop', status: 'unknown', code: 'outcome_unknown' };
  return { outcome: 'stop', status: 'failed', code: outcome.code };
}

async function runNode(ctx: Ctx, key: string, node: ProgramNode): Promise<Step> {
  const accountId = ctx.run.account_id;
  const contactId = ctx.run.contact_id as string;
  switch (node.type) {
    case 'condition': {
      const taken = evaluateCondition(node, await conditionFacts(ctx));
      return { outcome: 'next', next: taken ? node.yes : node.no, detail: taken ? 'yes' : 'no' };
    }
    case 'wait':
      return { outcome: 'wait', next: node.next, minutes: node.minutes };
    case 'send_text':
    case 'send_template':
    case 'send_flow':
      return send(ctx, key, node);
    case 'add_tag': {
      const added = await addContactTagIfAbsent(ctx.db, { accountId, contactId, tagId: node.tag_id });
      if (!added) return { outcome: 'next', next: node.next, detail: 'already_tagged' };
      const depth = Number(ctx.event.depth ?? 0) + 1;
      const chained = await ingestEvent(ctx.db, {
        accountId, eventKey: `tag:${ctx.run.id}:${key}`, source: 'tag', triggerTypes: ['tag_added'], contactId,
        conversationId: ctx.run.conversation_id, occurredAt: nowIso(ctx.now()), depth, facts: { tag_id: node.tag_id },
      }, { now: ctx.now(), env: ctx.env });
      return { outcome: 'next', next: node.next, detail: chained.status === 'depth_exceeded' ? 'tagged_chain_stopped' : 'tagged' };
    }
    case 'remove_tag':
      await removeContactTag(ctx.db, { accountId, contactId, tagId: node.tag_id });
      return { outcome: 'next', next: node.next, detail: 'untagged' };
    case 'assign': {
      const { data: member } = await ctx.db.from('profiles').select('user_id').eq('user_id', node.agent_id).eq('account_id', accountId).maybeSingle();
      if (!member) return { outcome: 'stop', status: 'failed', code: 'agent_not_in_account' };
      const { error } = await ctx.db.from('conversations').update({ assigned_agent_id: node.agent_id }).eq('account_id', accountId).eq('contact_id', contactId);
      if (error) return { outcome: 'stop', status: 'failed', code: 'assign_failed' };
      return { outcome: 'next', next: node.next, detail: 'assigned' };
    }
    case 'close_conversation': {
      const { error } = await ctx.db.from('conversations').update({ status: 'closed', updated_at: nowIso(ctx.now()) }).eq('account_id', accountId).eq('contact_id', contactId);
      if (error) return { outcome: 'stop', status: 'failed', code: 'close_failed' };
      return { outcome: 'next', next: node.next, detail: 'closed' };
    }
    default:
      return { outcome: 'stop', status: 'failed', code: 'step_unsupported' };
  }
}

/** Cancel the active runs of one workflow, or of the whole account (emergency pause). */
export async function cancelActiveRuns(db: SupabaseClient, filter: { accountId: string; automationId?: string }, reason: string, now = new Date()) {
  let query = db.from('sdc_workflow_runs')
    .update({ status: 'cancelled', end_reason: reason, ended_at: nowIso(now), lease_owner: null, lease_expires_at: null, updated_at: nowIso(now) })
    .eq('account_id', filter.accountId).in('status', ['queued', 'waiting']);
  if (filter.automationId) query = query.eq('automation_id', filter.automationId);
  const { data } = await query.select('id');
  // A run that is executing right now is cancelled at its next write or claim (it re-reads the controls).
  return ((data as Row[] | null) ?? []).length;
}

export { ACTIVE as ACTIVE_RUN_STATUSES };
