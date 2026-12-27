// KareOps Connect (SDC Phase 9E): durable workflow runtime — duplicate events, concurrent workers, restart
// recovery, delays, cancellation, limits, refusals, unknown outcomes and built-in ownership. The send core
// is mocked: nothing here reaches Meta.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/whatsapp/send-message', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/send-message')>()),
  sendMessageToConversation: vi.fn(),
}));

import { sendMessageToConversation, SendMessageError } from '@/lib/whatsapp/send-message';
import { KareOpsPolicyError } from '@/lib/sdc/policy';
import { SDC_DEFAULTS, SDC_UNIQUES, fakeSupabase, type Row } from '@/lib/sdc/test-support/fake-supabase';
import { compileWorkflow, RUN_LIMITS, type DraftStep, type Program } from './program';
import { RATE, cancelActiveRuns, drainRuns, ingestEvent, type WorkflowEventInput } from './runtime';

const send = vi.mocked(sendMessageToConversation);

const ACC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONTACT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CONV = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const AUTO = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const VER = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const TAG = '11111111-1111-4111-8111-111111111111';
const ENV = { SDC_ENV: 'development', NODE_ENV: 'production', SDC_WHATSAPP_ACCEPTANCE: 'simulation', SDC_WORKFLOW_AUTOMATION: 'enabled' };
const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function program(steps: [string, Record<string, unknown>][], trigger = 'new_message_received', trigger_config: Record<string, unknown> = {}): Program {
  const draft: DraftStep[] = steps.map(([step_type, step_config], i) => ({ id: sid(i + 1), step_type, step_config, position: i, parent_step_id: null, branch: null }));
  const result = compileWorkflow({ trigger_type: trigger, trigger_config, steps: draft, templates: new Map(), tags: new Set([TAG]), members: new Set(), linkOrigins: new Set() });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.program;
}

function world(prog: Program, extra: Record<string, Row[]> = {}) {
  return fakeSupabase({
    automations: [{ id: AUTO, account_id: ACC, trigger_type: prog.trigger.type, is_active: true }],
    sdc_workflow_versions: [{ id: VER, account_id: ACC, automation_id: AUTO, version: 1, status: 'published', definition: prog }],
    sdc_workflow_controls: [],
    sdc_workflow_events: [], sdc_workflow_runs: [], sdc_send_reservations: [],
    contacts: [{ id: CONTACT, account_id: ACC, name: 'Asha Rao', email: null, company: null }],
    conversations: [{ id: CONV, account_id: ACC, contact_id: CONTACT, status: 'open' }],
    tags: [{ id: TAG, account_id: ACC }], contact_tags: [], messages: [], profiles: [],
    ...extra,
  }, { uniques: SDC_UNIQUES, defaults: SDC_DEFAULTS });
}

const event = (over: Partial<WorkflowEventInput> = {}): WorkflowEventInput => ({
  accountId: ACC, eventKey: 'wa:wamid.ONE', source: 'inbound', triggerTypes: ['new_message_received'], contactId: CONTACT,
  conversationId: CONV, occurredAt: new Date().toISOString(), facts: {}, ...over,
});

const runs = (tables: Record<string, Row[]>) => tables.sdc_workflow_runs;
const texts = () => send.mock.calls.map(([, , params]) => (params as { contentText?: string }).contentText);

beforeEach(() => {
  send.mockReset();
  send.mockResolvedValue({ messageId: 'msg-1', whatsappMessageId: 'wamid.OUT' } as never);
});

describe('switches, tenant scope and version binding', () => {
  it('does nothing while the deployment switch is off', async () => {
    const { db, tables } = world(program([['send_message', { text: 'Hi' }]]));
    expect(await ingestEvent(db, event(), { env: { ...ENV, SDC_WORKFLOW_AUTOMATION: '' } })).toEqual({ status: 'disabled' });
    expect(await drainRuns(db, { env: { SDC_ENV: 'production', NODE_ENV: 'production', SDC_WORKFLOW_AUTOMATION: 'enabled' } })).toEqual({ disabled: true });
    expect(tables.sdc_workflow_events).toHaveLength(0);
  });

  it('runs the published snapshot it was queued with, even after a newer version is published', async () => {
    const { db, tables } = world(program([['send_message', { text: 'Version one' }]]));
    const outcome = await ingestEvent(db, event(), { env: ENV });
    expect(outcome).toMatchObject({ status: 'ingested', queued: [expect.any(String)] });
    tables.sdc_workflow_versions[0].status = 'superseded';
    tables.sdc_workflow_versions.push({ id: sid(99), account_id: ACC, automation_id: AUTO, version: 2, status: 'published', definition: program([['send_message', { text: 'Version two' }]]) });
    expect(await drainRuns(db, { env: ENV })).toMatchObject({ claimed: 1, completed: 1 });
    expect(texts()).toEqual(['Version one']);
    expect(send.mock.calls[0][2]).toMatchObject({ hostedSource: 'workflow', conversationId: CONV, messageType: 'text' });
  });

  it('never matches another account’s workflow and cancels a run whose contact left the account', async () => {
    const { db, tables } = world(program([['send_message', { text: 'Hi' }]]));
    expect(await ingestEvent(db, event({ accountId: OTHER }), { env: ENV })).toMatchObject({ status: 'ingested', queued: [] });
    await ingestEvent(db, event(), { env: ENV });
    tables.contacts[0].account_id = OTHER;
    await drainRuns(db, { env: ENV });
    expect(runs(tables)[0]).toMatchObject({ status: 'cancelled', end_reason: 'contact_not_in_account' });
    expect(send).not.toHaveBeenCalled();
  });

  it('cancels on claim when the workflow was disabled, retired or the account paused', async () => {
    for (const change of ['disabled', 'retired', 'paused'] as const) {
      const { db, tables } = world(program([['send_message', { text: 'Hi' }]]));
      await ingestEvent(db, event(), { env: ENV });
      if (change === 'disabled') tables.automations[0].is_active = false;
      if (change === 'retired') tables.sdc_workflow_versions[0].status = 'retired';
      if (change === 'paused') tables.sdc_workflow_controls.push({ account_id: ACC, paused: true });
      await drainRuns(db, { env: ENV });
      expect(runs(tables)[0]).toMatchObject({ status: 'cancelled', end_reason: { disabled: 'workflow_disabled', retired: 'workflow_retired', paused: 'account_paused' }[change] });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses new events while paused and fails closed when the pause cannot be read', async () => {
    const paused = world(program([['send_message', { text: 'Hi' }]]), { sdc_workflow_controls: [{ account_id: ACC, paused: true }] });
    expect(await ingestEvent(paused.db, event(), { env: ENV })).toEqual({ status: 'paused' });
    const broken = fakeSupabase({ sdc_workflow_controls: [] }, { fail: new Set(['sdc_workflow_controls']) });
    expect(await ingestEvent(broken.db, event(), { env: ENV })).toEqual({ status: 'unavailable' });
  });
});

describe('idempotency, concurrency and recovery', () => {
  it('records one event and one run for a replayed event key', async () => {
    const { db, tables } = world(program([['send_message', { text: 'Hi' }]]));
    await ingestEvent(db, event(), { env: ENV });
    const again = await ingestEvent(db, event(), { env: ENV });
    expect(again).toMatchObject({ status: 'ingested', queued: [], skipped: [{ reason: 'duplicate_event' }] });
    expect(tables.sdc_workflow_events).toHaveLength(1);
    expect(runs(tables)).toHaveLength(1);
  });

  it('keeps one active run per contact; a second event is recorded as skipped', async () => {
    const { db, tables } = world(program([['wait', { amount: 1, unit: 'hours' }], ['send_message', { text: 'Later' }]]));
    await ingestEvent(db, event(), { env: ENV });
    const second = await ingestEvent(db, event({ eventKey: 'wa:wamid.TWO' }), { env: ENV });
    expect(second).toMatchObject({ skipped: [{ reason: 'already_running' }] });
    expect(runs(tables).map(r => r.status).sort()).toEqual(['queued', 'skipped']);
  });

  it('lets exactly one of two concurrent workers claim a run, and sends once', async () => {
    const { db, tables } = world(program([['send_message', { text: 'Once' }]]));
    await ingestEvent(db, event(), { env: ENV });
    const [a, b] = await Promise.all([drainRuns(db, { env: ENV, owner: 'worker-a' }), drainRuns(db, { env: ENV, owner: 'worker-b' })]);
    expect((a as { claimed: number }).claimed + (b as { claimed: number }).claimed).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(runs(tables)[0]).toMatchObject({ status: 'completed', messages_sent: 1 });
  });

  it('recovers an expired lease without resending: a send in flight becomes unknown', async () => {
    const { db, tables } = world(program([['send_message', { text: 'Crashed' }]]));
    await ingestEvent(db, event(), { env: ENV });
    const run = runs(tables)[0];
    Object.assign(run, { status: 'running', fence: 1, lease_expires_at: new Date(Date.now() - 1000).toISOString() });
    tables.sdc_send_reservations.push({
      id: sid(50), account_id: ACC, idempotency_key: `sdca:${run.id}:${sid(1)}`, request_hash: 'x', status: 'sending',
      lease_expires_at: new Date(Date.now() - 1000).toISOString(), attempt_count: 1, created_at: new Date().toISOString(),
    });
    // The request hash must match for a replay; recompute it the way the runtime does.
    const { hashMaterial } = await import('@/lib/sdc/idempotency');
    tables.sdc_send_reservations[0].request_hash = hashMaterial({ kind: 'workflow_text', run: run.id, node: sid(1) });
    await drainRuns(db, { env: ENV });
    expect(send).not.toHaveBeenCalled();
    expect(run).toMatchObject({ status: 'unknown', end_reason: 'outcome_unknown' });
    expect(tables.sdc_send_reservations[0].status).toBe('unknown');
    // Never picked up again.
    expect(await drainRuns(db, { env: ENV })).toMatchObject({ claimed: 0 });
  });

  it('recovers after a crash that followed a confirmed send: continues without sending again', async () => {
    const { db, tables } = world(program([['send_message', { text: 'Sent before crash' }], ['add_tag', { tag_id: TAG }]]));
    await ingestEvent(db, event(), { env: ENV });
    const run = runs(tables)[0];
    Object.assign(run, { status: 'running', fence: 1, lease_expires_at: new Date(Date.now() - 1000).toISOString() });
    const { hashMaterial } = await import('@/lib/sdc/idempotency');
    tables.sdc_send_reservations.push({
      id: sid(51), account_id: ACC, idempotency_key: `sdca:${run.id}:${sid(1)}`, request_hash: hashMaterial({ kind: 'workflow_text', run: run.id, node: sid(1) }),
      status: 'sent', message_id: 'msg-0', whatsapp_message_id: 'wamid.0', attempt_count: 1, conversation_id: CONV, contact_id: CONTACT, contact_created: false,
      lease_expires_at: null, created_at: new Date().toISOString(),
    });
    await drainRuns(db, { env: ENV });
    expect(send).not.toHaveBeenCalled();
    expect(run.status).toBe('completed');
    expect((run.history as Row[]).map(h => h.outcome)).toEqual(['already_sent', 'tagged']);
    expect(tables.contact_tags).toHaveLength(1);
  });

  it('stops a worker that lost its lease at its next write', async () => {
    const { db, tables } = world(program([['add_tag', { tag_id: TAG }], ['send_message', { text: 'After tag' }]]));
    await ingestEvent(db, event(), { env: ENV });
    const run = runs(tables)[0];
    // Another worker re-claims (fence moves) while this one runs its first node.
    const original = tables.contact_tags;
    tables.contact_tags = new Proxy(original, {
      get(target, prop, receiver) {
        if (prop === 'push') return (...items: Row[]) => { run.fence = Number(run.fence) + 5; return target.push(...items); };
        return Reflect.get(target, prop, receiver);
      },
    });
    const result = await drainRuns(db, { env: ENV });
    expect(result).toMatchObject({ claimed: 1, deferred: 1 });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('delays, cancellation and limits', () => {
  it('waits durably, resumes when due, and honours Dental event delays', async () => {
    const { db, tables } = world(program([['send_message', { text: 'First' }], ['wait', { amount: 2, unit: 'hours' }], ['send_message', { text: 'Second' }]]));
    await ingestEvent(db, event(), { env: ENV });
    await drainRuns(db, { env: ENV });
    const run = runs(tables)[0];
    expect(run).toMatchObject({ status: 'waiting', cursor: sid(3), messages_sent: 1 });
    expect(await drainRuns(db, { env: ENV })).toMatchObject({ claimed: 0 });
    const later = () => new Date(Date.now() + 2 * 3_600_000 + 1000);
    expect(await drainRuns(db, { env: ENV, now: later, deadline: later().getTime() + 10_000 })).toMatchObject({ claimed: 1, completed: 1 });
    expect(texts()).toEqual(['First', 'Second']);

    const dental = world(program([['send_message', { text: 'Thanks for visiting' }]], 'dental_event', { event: 'appointment.completed', delay_minutes: 60 }));
    const occurredAt = new Date().toISOString();
    await ingestEvent(dental.db, event({ eventKey: 'dental:evt-1', source: 'dental', triggerTypes: ['dental_event'], facts: { dental_event: 'appointment.completed' }, occurredAt }), { env: ENV });
    expect(Date.parse(String(runs(dental.tables)[0].run_at)) - Date.parse(occurredAt)).toBe(3_600_000);
    await ingestEvent(dental.db, event({ eventKey: 'dental:evt-2', source: 'dental', triggerTypes: ['dental_event'], facts: { dental_event: 'appointment.cancelled' } }), { env: ENV });
    expect(runs(dental.tables)).toHaveLength(1);
  });

  it('cancels queued and waiting runs; they never execute afterwards', async () => {
    const { db, tables } = world(program([['wait', { amount: 1, unit: 'days' }], ['send_message', { text: 'Never' }]]));
    await ingestEvent(db, event(), { env: ENV });
    await drainRuns(db, { env: ENV });
    expect(runs(tables)[0].status).toBe('waiting');
    expect(await cancelActiveRuns(db, { accountId: ACC, automationId: AUTO }, 'workflow_retired')).toBe(1);
    const later = () => new Date(Date.now() + 2 * 86_400_000);
    expect(await drainRuns(db, { env: ENV, now: later, deadline: later().getTime() + 10_000 })).toMatchObject({ claimed: 0 });
    expect(runs(tables)[0]).toMatchObject({ status: 'cancelled', end_reason: 'workflow_retired' });
    expect(send).not.toHaveBeenCalled();
  });

  it('stops a running workflow before its next message when the account is paused mid-run', async () => {
    const { db, tables } = world(program([['add_tag', { tag_id: TAG }], ['send_message', { text: 'Blocked' }]]));
    await ingestEvent(db, event(), { env: ENV });
    const original = tables.contact_tags;
    tables.contact_tags = new Proxy(original, {
      get(target, prop, receiver) {
        if (prop === 'push') return (...items: Row[]) => { tables.sdc_workflow_controls.push({ account_id: ACC, paused: true }); return target.push(...items); };
        return Reflect.get(target, prop, receiver);
      },
    });
    await drainRuns(db, { env: ENV });
    expect(runs(tables)[0]).toMatchObject({ status: 'cancelled', end_reason: 'account_paused' });
    expect(send).not.toHaveBeenCalled();
  });

  it('enforces the step and message caps on resumed runs', async () => {
    const { db, tables } = world(program([['send_message', { text: 'Capped' }]]));
    await ingestEvent(db, event(), { env: ENV });
    runs(tables)[0].messages_sent = RUN_LIMITS.messages;
    await drainRuns(db, { env: ENV });
    expect(runs(tables)[0]).toMatchObject({ status: 'failed', end_reason: 'message_limit' });

    const other = world(program([['close_conversation', {}]]));
    await ingestEvent(other.db, event(), { env: ENV });
    runs(other.tables)[0].steps_executed = RUN_LIMITS.steps;
    await drainRuns(other.db, { env: ENV });
    expect(runs(other.tables)[0]).toMatchObject({ status: 'failed', end_reason: 'step_limit' });
    expect(send).not.toHaveBeenCalled();
  });

  it('prevents tag loops: chained tag events stop at the maximum depth', async () => {
    const { db, tables } = world(program([['add_tag', { tag_id: TAG }]], 'tag_added', { tag_id: TAG }));
    expect(await ingestEvent(db, event({ eventKey: 'tag:x', source: 'tag', triggerTypes: ['tag_added'], depth: 4, facts: { tag_id: TAG } }), { env: ENV })).toEqual({ status: 'depth_exceeded' });
    await ingestEvent(db, event({ eventKey: 'tag:y', source: 'tag', triggerTypes: ['tag_added'], depth: 3, facts: { tag_id: TAG } }), { env: ENV });
    await drainRuns(db, { env: ENV });
    expect((runs(tables)[0].history as Row[])[0]).toMatchObject({ outcome: 'tagged_chain_stopped' });
    expect(tables.sdc_workflow_events).toHaveLength(1);
  });

  it('rate-limits per contact per day (skipped runs do not count)', async () => {
    const prior = Array.from({ length: RATE.perContactDay }, (_, i) => ({
      id: sid(200 + i), account_id: ACC, automation_id: AUTO, version_id: VER, event_id: sid(300 + i), contact_id: CONTACT,
      status: 'completed', created_at: new Date().toISOString(),
    }));
    const { db, tables } = world(program([['send_message', { text: 'Hi' }]]), {
      sdc_workflow_runs: [...prior, { id: sid(250), account_id: ACC, automation_id: AUTO, event_id: sid(350), contact_id: CONTACT, status: 'skipped', created_at: new Date().toISOString() }],
    });
    const outcome = await ingestEvent(db, event(), { env: ENV });
    expect(outcome).toMatchObject({ queued: [], skipped: [{ reason: 'contact_rate_limited' }] });
    expect(runs(tables).filter(r => r.status === 'skipped')).toHaveLength(2);
    tables.sdc_workflow_runs = runs(tables).filter(r => r.status !== 'completed').slice(0, 1);
    expect(await ingestEvent(db, event({ eventKey: 'wa:wamid.NEW' }), { env: ENV })).toMatchObject({ queued: [expect.any(String)] });
  });
});

describe('send outcomes and ownership', () => {
  it('records a definite refusal (consent, budget) as failed with its code', async () => {
    for (const err of [
      new SendMessageError('consent_required', 'No WhatsApp opt-in is recorded.', 403),
      // The sender budget's own refusal (sender-budget.ts).
      new KareOpsPolicyError('testing_message_not_allowed', 'The sender budget, operator approval or duplicate-send check refused this submission.'),
    ]) {
      send.mockRejectedValueOnce(err);
      const { db, tables } = world(program([['send_message', { text: 'Refused' }]]));
      await ingestEvent(db, event(), { env: ENV });
      await drainRuns(db, { env: ENV });
      expect(runs(tables)[0]).toMatchObject({ status: 'failed', end_reason: err.code });
      expect(tables.sdc_send_reservations[0].status).toBe('failed');
    }
  });

  it('marks an ambiguous outcome unknown and never resubmits it', async () => {
    send.mockRejectedValueOnce(new Error('socket hang up'));
    const { db, tables } = world(program([['send_message', { text: 'Maybe' }], ['send_message', { text: 'Never after unknown' }]]));
    await ingestEvent(db, event(), { env: ENV });
    await drainRuns(db, { env: ENV });
    expect(runs(tables)[0]).toMatchObject({ status: 'unknown', end_reason: 'outcome_unknown' });
    expect(tables.sdc_send_reservations[0].status).toBe('unknown');
    await drainRuns(db, { env: ENV });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('defers to the built-in welcome for a welcome-eligible inbound message it already answered', async () => {
    const welcomeEnv = { ...ENV, SDC_WELCOME_AUTOMATION: 'enabled' };
    const { db, tables } = world(program([['send_message', { text: 'Workflow hello' }], ['add_tag', { tag_id: TAG }]]), {
      sdc_send_reservations: [{ id: sid(60), account_id: ACC, idempotency_key: `sdcw-guard:${CONV}:none`, request_hash: 'sdcw:welcome-owner', status: 'sent', attempt_count: 1 }],
    });
    await ingestEvent(db, event({ facts: { welcome_anchor: 'none' } }), { env: welcomeEnv });
    await drainRuns(db, { env: welcomeEnv });
    expect(send).not.toHaveBeenCalled();
    expect((runs(tables)[0].history as Row[]).map(h => h.outcome)).toEqual(['skipped_owned_by_welcome', 'tagged']);
  });

  it('claims the welcome period first when it answers, so the welcome cannot also answer', async () => {
    const welcomeEnv = { ...ENV, SDC_WELCOME_AUTOMATION: 'enabled' };
    const { db, tables } = world(program([['send_message', { text: 'One' }], ['send_message', { text: 'Two' }]]));
    await ingestEvent(db, event({ facts: { welcome_anchor: 'none' } }), { env: welcomeEnv });
    await drainRuns(db, { env: welcomeEnv });
    expect(texts()).toEqual(['One', 'Two']);
    const guard = tables.sdc_send_reservations.find(r => String(r.idempotency_key).startsWith('sdcw-guard:'));
    expect(guard?.request_hash).toBe(`sdca:${runs(tables)[0].id}`);
    const { claimWelcomePeriod } = await import('@/lib/sdc/welcome');
    expect(await claimWelcomePeriod(db, { accountId: ACC, conversationId: CONV, anchor: 'none', callerKey: 'sdcw:welcome' })).toBe('taken');
  });
});
