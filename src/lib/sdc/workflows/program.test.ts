// KareOps Connect (SDC Phase 9E): workflow validation, branching and deterministic compilation.
import { describe, expect, it } from 'vitest';

import {
  LIMITS, compileWorkflow, evaluateCondition, previewProgram, programHash, renderText, triggerMatches, workflowTextIssue,
  type CompileInput, type DraftStep, type ProgramNode,
} from './program';

const TAG = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const step = (n: number, step_type: string, step_config: Record<string, unknown> = {}, extra: Partial<DraftStep> = {}): DraftStep =>
  ({ id: id(n), step_type, step_config, position: n, parent_step_id: null, branch: null, ...extra });

function input(steps: DraftStep[], over: Partial<CompileInput> = {}): CompileInput {
  return {
    trigger_type: 'new_message_received', trigger_config: {}, steps,
    templates: new Map([['visit_update:en', { name: 'visit_update', language: 'en', content_hash: 'a'.repeat(64), body_params: 1 }]]),
    tags: new Set([TAG]), members: new Set([AGENT]), linkOrigins: new Set(['https://app.saidentalcare.in']),
    ...over,
  };
}

const codes = (result: ReturnType<typeof compileWorkflow>) => (result.ok ? [] : result.issues.map(issue => issue.code));

describe('compileWorkflow', () => {
  it('compiles a linear workflow into a flat graph with successors', () => {
    const result = compileWorkflow(input([
      step(1, 'send_message', { text: 'Hi {{contact.first_name}}' }),
      step(2, 'add_tag', { tag_id: TAG }),
      step(3, 'wait', { amount: 2, unit: 'hours' }),
      step(4, 'close_conversation'),
    ]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.program.entry).toBe(id(1));
    expect(result.program.nodes[id(1)]).toEqual({ type: 'send_text', text: 'Hi {{contact.first_name}}', next: id(2) });
    expect(result.program.nodes[id(3)]).toEqual({ type: 'wait', minutes: 120, next: id(4) });
    expect(result.program.nodes[id(4)]).toEqual({ type: 'close_conversation', next: null });
    expect(result.hash).toBe(programHash(result.program));
  });

  it('branches: each branch continues to the step after the condition', () => {
    const result = compileWorkflow(input([
      step(1, 'condition', { subject: 'tag_presence', operand: TAG }),
      step(2, 'send_message', { text: 'Tagged' }, { parent_step_id: id(1), branch: 'yes', position: 0 }),
      step(3, 'send_message', { text: 'Not tagged' }, { parent_step_id: id(1), branch: 'no', position: 0 }),
      step(4, 'close_conversation', {}, { position: 5 }),
    ]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const condition = result.program.nodes[id(1)] as Extract<ProgramNode, { type: 'condition' }>;
    expect([condition.yes, condition.no]).toEqual([id(2), id(3)]);
    expect((result.program.nodes[id(2)] as { next: string }).next).toBe(id(4));
    expect((result.program.nodes[id(3)] as { next: string }).next).toBe(id(4));
  });

  it('is deterministic: the same draft gives the same hash regardless of row order', () => {
    const steps = [step(1, 'send_message', { text: 'a' }), step(2, 'remove_tag', { tag_id: TAG })];
    const a = compileWorkflow(input(steps));
    const b = compileWorkflow(input([...steps].reverse()));
    expect(a.ok && b.ok && a.hash === b.hash).toBe(true);
    const c = compileWorkflow(input([step(1, 'send_message', { text: 'b' }), step(2, 'remove_tag', { tag_id: TAG })]));
    expect(c.ok && a.ok && c.hash !== a.hash).toBe(true);
  });

  it('keeps unsupported triggers and actions explicitly disabled', () => {
    for (const trigger of ['time_based', 'new_contact_created', 'conversation_assigned', 'interactive_reply']) {
      expect(codes(compileWorkflow(input([step(1, 'close_conversation')], { trigger_type: trigger })))).toContain('trigger_disabled');
    }
    for (const type of ['send_webhook', 'send_buttons', 'send_list', 'update_contact_field', 'create_deal']) {
      expect(codes(compileWorkflow(input([step(1, type, { url: 'https://example.test' })])))).toContain('step_disabled');
    }
    expect(codes(compileWorkflow(input([step(1, 'run_javascript', { code: '1' })])))).toContain('step_disabled');
  });

  it('validates triggers: keywords, account tags and Dental events with bounded delays', () => {
    expect(codes(compileWorkflow(input([step(1, 'close_conversation')], { trigger_type: 'keyword_match', trigger_config: { keywords: [] } })))).toContain('trigger_invalid');
    expect(codes(compileWorkflow(input([step(1, 'close_conversation')], { trigger_type: 'tag_added', trigger_config: { tag_id: AGENT } })))).toContain('trigger_invalid');
    expect(codes(compileWorkflow(input([step(1, 'close_conversation')], { trigger_type: 'dental_event', trigger_config: { event: 'appointment.reminder' } })))).toContain('trigger_invalid');
    expect(codes(compileWorkflow(input([step(1, 'close_conversation')], { trigger_type: 'dental_event', trigger_config: { event: 'appointment.booked', delay_minutes: LIMITS.dentalDelayMinutes + 1 } })))).toContain('trigger_invalid');
    const ok = compileWorkflow(input([step(1, 'close_conversation')], { trigger_type: 'dental_event', trigger_config: { event: 'appointment.completed', delay_minutes: 60 } }));
    expect(ok.ok && ok.program.trigger).toEqual({ type: 'dental_event', event: 'appointment.completed', delay_minutes: 60 });
  });

  it('refuses unsafe text, unknown placeholders and links outside the clinic portal', () => {
    const origins = new Set(['https://app.saidentalcare.in']);
    expect(workflowTextIssue('Hello {{contact.phone}}', origins)).toMatch(/first_name/);
    expect(workflowTextIssue('See https://evil.example/portal', origins)).toMatch(/portal/);
    expect(workflowTextIssue('See https://app.saidentalcare.in/portal?x=1', origins)).toMatch(/portal/);
    expect(workflowTextIssue('Book at https://app.saidentalcare.in/portal/book.', origins)).toBeNull();
    expect(workflowTextIssue('x'.repeat(LIMITS.textLength + 1), origins)).toMatch(/characters/);
  });

  it('requires a synced utility template with exactly its body values, and only specific in-account assignment', () => {
    expect(codes(compileWorkflow(input([step(1, 'send_template', { template_name: 'promo', language: 'en' })])))).toContain('template_unavailable');
    expect(codes(compileWorkflow(input([step(1, 'send_template', { template_name: 'visit_update', language: 'en', variables: {} })])))).toContain('step_invalid');
    expect(codes(compileWorkflow(input([step(1, 'send_template', { template_name: 'visit_update', language: 'en', variables: { 1: 'see www.x.test' } })])))).toContain('step_invalid');
    const ok = compileWorkflow(input([step(1, 'send_template', { template_name: 'visit_update', language: 'en', variables: { 1: '{{contact.first_name}}' } })]));
    expect(ok.ok).toBe(true);
    expect(codes(compileWorkflow(input([step(1, 'assign_conversation', { mode: 'round_robin' })])))).toContain('step_invalid');
    expect(codes(compileWorkflow(input([step(1, 'assign_conversation', { mode: 'specific', agent_id: TAG })])))).toContain('step_invalid');
    expect(compileWorkflow(input([step(1, 'assign_conversation', { mode: 'specific', agent_id: AGENT })])).ok).toBe(true);
  });

  it('bounds size, messages, waits and nesting', () => {
    const many = Array.from({ length: LIMITS.nodes + 1 }, (_, i) => step(i + 1, 'close_conversation'));
    expect(codes(compileWorkflow(input(many)))).toContain('too_many_steps');
    const sends = Array.from({ length: LIMITS.messaging + 1 }, (_, i) => step(i + 1, 'send_message', { text: 'x' }));
    expect(codes(compileWorkflow(input(sends)))).toContain('too_many_messages');
    expect(codes(compileWorkflow(input([step(1, 'wait', { amount: 31, unit: 'days' })])))).toContain('too_much_waiting');
    const nested = [1, 2, 3, 4].map(n => step(n, 'condition', { subject: 'message_content', value: 'x' }, n === 1 ? {} : { parent_step_id: id(n - 1), branch: 'yes', position: 0 }));
    expect(compileWorkflow(input(nested)).ok).toBe(false);
    expect(codes(compileWorkflow(input([])))).toContain('empty');
    expect(codes(compileWorkflow(input([step(2, 'close_conversation', {}, { parent_step_id: id(9), branch: 'yes' })])))).toContain('step_orphaned');
  });
});

describe('matching, conditions and preview', () => {
  it('matches keywords by mode and tag and Dental triggers exactly', () => {
    const word = { type: 'keyword_match' as const, keywords: ['book'], match_type: 'word' as const };
    expect(triggerMatches(word, 'keyword_match', { message_text: 'I want to Book.' })).toBe(true);
    expect(triggerMatches(word, 'keyword_match', { message_text: 'notebook' })).toBe(false);
    expect(triggerMatches({ type: 'keyword_match', keywords: ['hi'], match_type: 'exact' }, 'keyword_match', { message_text: ' HI ' })).toBe(true);
    expect(triggerMatches({ type: 'tag_added', tag_id: TAG }, 'tag_added', { tag_id: AGENT })).toBe(false);
    expect(triggerMatches({ type: 'dental_event', event: 'appointment.booked' }, 'dental_event', { dental_event: 'appointment.cancelled' })).toBe(false);
    expect(triggerMatches({ type: 'new_message_received' }, 'keyword_match', {})).toBe(false);
  });

  it('evaluates Asia/Kolkata time windows, including windows past midnight', () => {
    const node = (operand: string) => ({ type: 'condition' as const, subject: 'time_of_day' as const, operand, value: '', timezone: 'Asia/Kolkata', yes: null, no: null });
    const facts = (iso: string) => ({ tags: new Set<string>(), contact: {}, message_text: '', now: new Date(iso) });
    expect(evaluateCondition(node('09:00-18:00'), facts('2026-12-21T04:00:00Z'))).toBe(true); // 09:30 IST
    expect(evaluateCondition(node('09:00-18:00'), facts('2026-12-21T13:00:00Z'))).toBe(false); // 18:30 IST
    expect(evaluateCondition(node('22:00-06:00'), facts('2026-12-21T20:00:00Z'))).toBe(true); // 01:30 IST
  });

  it('renders only a safe first name and previews the path without side effects', () => {
    expect(renderText('Hi {{contact.first_name}}', { name: 'Asha Rao' })).toBe('Hi Asha');
    expect(renderText('Hi {{ contact.first_name }}', { name: 'https://x.test' })).toBe('Hi there');
    const result = compileWorkflow(input([
      step(1, 'condition', { subject: 'message_content', value: 'price' }),
      step(2, 'send_message', { text: 'Prices' }, { parent_step_id: id(1), branch: 'yes', position: 0 }),
    ]));
    if (!result.ok) throw new Error('expected a valid program');
    const path = previewProgram(result.program, { tags: new Set(), contact: {}, message_text: 'What is the PRICE?', now: new Date() });
    expect(path.map(p => p.outcome)).toEqual(['yes', 'would send text: Prices']);
    expect(previewProgram(result.program, { tags: new Set(), contact: {}, message_text: 'hello', now: new Date() }).map(p => p.outcome)).toEqual(['no']);
  });
});
