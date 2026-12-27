// ============================================================
// KareOps Connect (SDC Phase 9E) — workflow programs.
//
// A workflow is an existing automation (trigger + step tree, edited in the existing builder). Publishing
// validates it against the SDC allowlist and compiles it into an immutable program: a flat graph of nodes
// keyed by step id, each naming its successor(s). Runs execute only a published program, so editing the
// draft never changes a run in progress, and the same input always takes the same path.
//
// Pure module: no I/O. The runtime (runtime.ts) supplies facts and performs actions.
// ============================================================

import { createHash } from 'node:crypto';

export const PROGRAM_FORMAT = 1;

export const WORKFLOW_TRIGGERS = ['new_message_received', 'keyword_match', 'first_inbound_message', 'tag_added', 'dental_event'] as const;
export type WorkflowTrigger = (typeof WORKFLOW_TRIGGERS)[number];

/** Non-clinical Dental business events a workflow may react to. Appointment reminders stay with 9D. */
export const DENTAL_EVENTS = ['appointment.booked', 'appointment.rescheduled', 'appointment.cancelled', 'appointment.completed'] as const;
export type DentalEvent = (typeof DENTAL_EVENTS)[number];

/** Triggers and steps that exist in the builder but never execute in an SDC deployment. */
export const DISABLED_TRIGGERS: Record<string, string> = {
  time_based: 'A contact-less schedule would address many contacts at once (a broadcast, Phase 9H). Use a Dental event with a delay or a wait step.',
  new_contact_created: 'Use the first-contact trigger.',
  conversation_assigned: 'Staff assignment is not a workflow trigger in this release.',
  interactive_reply: 'Interactive menus are not supported in SDC workflows.',
};
export const DISABLED_STEPS: Record<string, string> = {
  send_webhook: 'External HTTP actions are disabled.',
  send_buttons: 'Interactive menus are not supported in SDC workflows.',
  send_list: 'Interactive menus are not supported in SDC workflows.',
  update_contact_field: 'Contact field writes are disabled for workflows.',
  create_deal: 'Deal creation is disabled for workflows.',
};

export const LIMITS = Object.freeze({
  nodes: 30,
  messaging: 5,
  waits: 5,
  conditionDepth: 3,
  totalWaitMinutes: 30 * 24 * 60,
  dentalDelayMinutes: 14 * 24 * 60,
  textLength: 1000,
  templateParam: 60,
  keywords: 20,
});

/** Per-run execution bounds (independent of the definition). */
export const RUN_LIMITS = Object.freeze({ steps: 60, messages: 5, stepsPerPass: 25 });

export type ConditionSubject = 'tag_presence' | 'contact_field' | 'message_content' | 'time_of_day';

export type ProgramNode =
  | { type: 'send_text'; text: string; next: string | null }
  | { type: 'send_template'; template_name: string; language: string; params: string[]; content_hash: string; next: string | null }
  | { type: 'send_flow'; flow_kind: 'appointment_request'; next: string | null }
  | { type: 'add_tag' | 'remove_tag'; tag_id: string; next: string | null }
  | { type: 'assign'; agent_id: string; next: string | null }
  | { type: 'close_conversation'; next: string | null }
  | { type: 'condition'; subject: ConditionSubject; operand: string; value: string; timezone: string; yes: string | null; no: string | null }
  | { type: 'wait'; minutes: number; next: string | null };

export type MessagingNodeType = 'send_text' | 'send_template' | 'send_flow';
export const MESSAGING: ReadonlySet<string> = new Set(['send_text', 'send_template', 'send_flow']);

export interface TriggerSpec {
  type: WorkflowTrigger;
  keywords?: string[];
  match_type?: 'exact' | 'contains' | 'word';
  case_sensitive?: boolean;
  tag_id?: string;
  event?: DentalEvent;
  delay_minutes?: number;
}

export interface Program {
  format: typeof PROGRAM_FORMAT;
  trigger: TriggerSpec;
  entry: string | null;
  nodes: Record<string, ProgramNode>;
}

export interface DraftStep {
  id: string;
  parent_step_id?: string | null;
  branch?: 'yes' | 'no' | null;
  step_type: string;
  step_config: Record<string, unknown>;
  position: number;
}

export interface TemplateBinding { name: string; language: string; content_hash: string; body_params: number }

export interface CompileInput {
  trigger_type: string;
  trigger_config: Record<string, unknown> | null;
  steps: DraftStep[];
  /** Synced, approved utility templates of this account, by `name:language`. */
  templates: ReadonlyMap<string, TemplateBinding>;
  /** Tag ids of this account. */
  tags: ReadonlySet<string>;
  /** User ids of this account's members. */
  members: ReadonlySet<string>;
  /** Origins whose `/portal…` links may appear in workflow text. */
  linkOrigins: ReadonlySet<string>;
}

export interface ValidationIssue { step_id: string | null; code: string; message: string }
export type CompileResult = { ok: true; program: Program; hash: string } | { ok: false; issues: ValidationIssue[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const URL_IN_TEXT = /https?:\/\/[^\s<>"']+/gi;
const PLACEHOLDER = /\{\{\s*([^}]*?)\s*\}\}/g;
const FIELDS = new Set(['name', 'email', 'company']);
const WINDOW = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .map(key => [key, canonical((value as Record<string, unknown>)[key])]));
  }
  return value;
}

export function programHash(program: Program): string {
  return createHash('sha256').update(JSON.stringify(canonical(program))).digest('hex');
}

/** Workflow text: bounded, no control characters, only `{{contact.first_name}}`, links only to `<allowed origin>/portal…`. */
export function workflowTextIssue(text: string, linkOrigins: ReadonlySet<string>): string | null {
  if (!text.trim() || text.length > LIMITS.textLength) return `Text must be 1-${LIMITS.textLength} characters.`;
  if (CONTROL.test(text)) return 'Text contains control characters.';
  for (const match of text.matchAll(PLACEHOLDER)) {
    if (match[1] !== 'contact.first_name') return 'Only {{contact.first_name}} may be used in workflow text.';
  }
  for (const raw of text.match(URL_IN_TEXT) ?? []) {
    let url: URL;
    try { url = new URL(raw.replace(/[.,;:!?)\]]+$/, '')); } catch { return 'Text contains an invalid link.'; }
    if (!linkOrigins.has(url.origin) || !(url.pathname === '/portal' || url.pathname.startsWith('/portal/')) ||
        url.search || url.hash || url.username || url.password) {
      return 'Links may only point to the clinic portal on an allowed origin (KAREOPS_WELCOME_LINK_ORIGINS), without query or fragment.';
    }
  }
  return null;
}

function templateParamIssue(value: string): string | null {
  if (value === '{{contact.first_name}}') return null;
  if (!value.trim() || value.length > LIMITS.templateParam || CONTROL.test(value) || /\{\{|\}\}/.test(value) ||
      /https?:|www\.|\/\//i.test(value)) {
    return `Template values must be 1-${LIMITS.templateParam} characters without links, or {{contact.first_name}}.`;
  }
  return null;
}

function triggerSpec(type: string, cfg: Record<string, unknown>, issues: ValidationIssue[], tags: ReadonlySet<string>): TriggerSpec | null {
  const issue = (code: string, message: string) => { issues.push({ step_id: null, code, message }); return null; };
  if (type in DISABLED_TRIGGERS) return issue('trigger_disabled', DISABLED_TRIGGERS[type]);
  if (!(WORKFLOW_TRIGGERS as readonly string[]).includes(type)) return issue('trigger_unsupported', 'This trigger is not supported.');
  const trigger = type as WorkflowTrigger;
  if (trigger === 'keyword_match') {
    const keywords = Array.isArray(cfg.keywords) ? cfg.keywords.filter((k): k is string => typeof k === 'string').map(k => k.trim()).filter(Boolean) : [];
    if (!keywords.length || keywords.length > LIMITS.keywords || keywords.some(k => k.length > 60)) {
      return issue('trigger_invalid', `Keyword triggers need 1-${LIMITS.keywords} keywords of at most 60 characters.`);
    }
    const matchType = cfg.match_type === 'exact' || cfg.match_type === 'word' ? cfg.match_type : 'contains';
    return { type: trigger, keywords, match_type: matchType, case_sensitive: cfg.case_sensitive === true };
  }
  if (trigger === 'tag_added') {
    if (typeof cfg.tag_id !== 'string' || !tags.has(cfg.tag_id)) return issue('trigger_invalid', 'Choose a tag of this account.');
    return { type: trigger, tag_id: cfg.tag_id };
  }
  if (trigger === 'dental_event') {
    if (!(DENTAL_EVENTS as readonly string[]).includes(String(cfg.event))) return issue('trigger_invalid', 'Choose a supported Dental event.');
    const delay = cfg.delay_minutes === undefined ? 0 : Number(cfg.delay_minutes);
    if (!Number.isInteger(delay) || delay < 0 || delay > LIMITS.dentalDelayMinutes) {
      return issue('trigger_invalid', `The delay must be 0-${LIMITS.dentalDelayMinutes} minutes.`);
    }
    return { type: trigger, event: cfg.event as DentalEvent, delay_minutes: delay };
  }
  return { type: trigger };
}

/** Validate a draft against the SDC allowlist and compile it. Deterministic for the same input. */
export function compileWorkflow(input: CompileInput): CompileResult {
  const issues: ValidationIssue[] = [];
  const trigger = triggerSpec(input.trigger_type, input.trigger_config ?? {}, issues, input.tags);
  const steps = [...input.steps];
  const byId = new Map(steps.map(step => [step.id, step]));
  const scope = (parent: string | null, branch: 'yes' | 'no' | null) => steps
    .filter(step => (step.parent_step_id ?? null) === parent && (parent === null || (step.branch ?? 'yes') === branch))
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));

  if (steps.length > LIMITS.nodes) issues.push({ step_id: null, code: 'too_many_steps', message: `A workflow may have at most ${LIMITS.nodes} steps.` });
  for (const step of steps) {
    if (!UUID.test(step.id)) issues.push({ step_id: step.id, code: 'step_invalid', message: 'Step id is not valid.' });
    if (step.parent_step_id && byId.get(step.parent_step_id)?.step_type !== 'condition') {
      issues.push({ step_id: step.id, code: 'step_orphaned', message: 'This step belongs to a missing condition.' });
    }
  }

  const nodes: Record<string, ProgramNode> = {};
  let messaging = 0, waits = 0, waitMinutes = 0;

  const compileScope = (list: DraftStep[], after: string | null, depth: number): string | null => {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const step = list[index];
      const next: string | null = index + 1 < list.length ? list[index + 1].id : after;
      const cfg = step.step_config ?? {};
      const fail = (message: string, code = 'step_invalid') => issues.push({ step_id: step.id, code, message });
      switch (step.step_type) {
        case 'send_message': {
          messaging += 1;
          const text = typeof cfg.text === 'string' ? cfg.text : '';
          const problem = workflowTextIssue(text, input.linkOrigins);
          if (problem) fail(problem);
          nodes[step.id] = { type: 'send_text', text, next };
          break;
        }
        case 'send_template': {
          messaging += 1;
          const name = typeof cfg.template_name === 'string' ? cfg.template_name : '';
          const language = typeof cfg.language === 'string' ? cfg.language : '';
          const binding = input.templates.get(`${name}:${language}`);
          const variables = cfg.variables && typeof cfg.variables === 'object' ? cfg.variables as Record<string, unknown> : {};
          const params = Object.keys(variables).filter(key => /^\d+$/.test(key)).sort((a, b) => Number(a) - Number(b)).map(key => String(variables[key] ?? ''));
          if (!binding) fail('Choose a synced, approved UTILITY template and its exact language.', 'template_unavailable');
          else if (params.length !== binding.body_params) fail(`This template needs exactly ${binding.body_params} values.`);
          for (const value of params) { const problem = templateParamIssue(value); if (problem) { fail(problem); break; } }
          nodes[step.id] = { type: 'send_template', template_name: name, language, params, content_hash: binding?.content_hash ?? '', next };
          break;
        }
        case 'send_flow': {
          messaging += 1;
          if (cfg.flow_kind !== 'appointment_request') fail('Choose a supported WhatsApp Flow.');
          nodes[step.id] = { type: 'send_flow', flow_kind: 'appointment_request', next };
          break;
        }
        case 'add_tag':
        case 'remove_tag': {
          const tagId = typeof cfg.tag_id === 'string' ? cfg.tag_id : '';
          if (!input.tags.has(tagId)) fail('Choose a tag of this account.');
          nodes[step.id] = { type: step.step_type, tag_id: tagId, next };
          break;
        }
        case 'assign_conversation': {
          const agent = typeof cfg.agent_id === 'string' ? cfg.agent_id : '';
          if (cfg.mode !== 'specific' || !input.members.has(agent)) fail('Assign to a specific member of this account (round robin is not supported).');
          nodes[step.id] = { type: 'assign', agent_id: agent, next };
          break;
        }
        case 'close_conversation':
          nodes[step.id] = { type: 'close_conversation', next };
          break;
        case 'wait': {
          waits += 1;
          const amount = Number(cfg.amount);
          const unit = cfg.unit === 'days' ? 1440 : cfg.unit === 'hours' ? 60 : cfg.unit === 'minutes' ? 1 : 0;
          const minutes = Number.isInteger(amount) && amount > 0 && unit ? amount * unit : 0;
          if (!minutes) fail('A wait needs a positive whole amount of minutes, hours or days.');
          waitMinutes += minutes;
          nodes[step.id] = { type: 'wait', minutes, next };
          break;
        }
        case 'condition': {
          if (depth >= LIMITS.conditionDepth) fail(`Conditions may be nested at most ${LIMITS.conditionDepth} deep.`);
          const subject = String(cfg.subject ?? '');
          const operand = typeof cfg.operand === 'string' ? cfg.operand : '';
          const value = typeof cfg.value === 'string' ? cfg.value.trim() : '';
          const timezone = typeof cfg.timezone === 'string' && cfg.timezone ? cfg.timezone : 'Asia/Kolkata';
          if (subject === 'tag_presence' ? !input.tags.has(operand)
            : subject === 'contact_field' ? !FIELDS.has(operand) || !value || value.length > 120
            : subject === 'message_content' ? !value || value.length > 120
            : subject === 'time_of_day' ? !WINDOW.test(operand) || timezone !== 'Asia/Kolkata'
            : true) {
            fail('Condition is incomplete or unsupported (tag, name/email/company, message text, or an Asia/Kolkata time window).');
          }
          const yes = compileScope(scope(step.id, 'yes'), next, depth + 1);
          const no = compileScope(scope(step.id, 'no'), next, depth + 1);
          nodes[step.id] = { type: 'condition', subject: subject as ConditionSubject, operand, value, timezone, yes, no };
          break;
        }
        default:
          fail(DISABLED_STEPS[step.step_type] ?? 'This step is not supported in SDC workflows.', 'step_disabled');
      }
    }
    return list[0]?.id ?? after;
  };

  const entry = compileScope(scope(null, null), null, 0);
  if (!entry) issues.push({ step_id: null, code: 'empty', message: 'Add at least one step.' });
  if (messaging > LIMITS.messaging) issues.push({ step_id: null, code: 'too_many_messages', message: `A workflow may send at most ${LIMITS.messaging} messages.` });
  if (waits > LIMITS.waits || waitMinutes > LIMITS.totalWaitMinutes) {
    issues.push({ step_id: null, code: 'too_much_waiting', message: `At most ${LIMITS.waits} waits and 30 days of waiting in total.` });
  }
  if (Object.keys(nodes).length !== steps.length) issues.push({ step_id: null, code: 'step_orphaned', message: 'Some steps are not reachable.' });
  if (!trigger || issues.length) return { ok: false, issues };
  const program: Program = { format: PROGRAM_FORMAT, trigger, entry, nodes };
  return { ok: true, program, hash: programHash(program) };
}

/** Successor of a non-condition node. */
export function successor(node: ProgramNode): string | null {
  return node.type === 'condition' ? null : node.next;
}

// ------------------------------------------------------------
// Trigger matching and condition evaluation (pure, over facts)
// ------------------------------------------------------------

export interface EventFacts {
  message_text?: string;
  tag_id?: string;
  dental_event?: string;
}

function wholeWord(text: string, keyword: string, caseSensitive: boolean): boolean {
  const escape = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escape}(?![\\p{L}\\p{N}_])`, caseSensitive ? 'u' : 'iu').test(text);
}

export function triggerMatches(trigger: TriggerSpec, type: string, facts: EventFacts): boolean {
  if (trigger.type !== type) return false;
  if (trigger.type === 'keyword_match') {
    const text = facts.message_text ?? '';
    if (!text) return false;
    const sensitive = trigger.case_sensitive === true;
    return (trigger.keywords ?? []).some(raw => {
      if (trigger.match_type === 'word') return wholeWord(text, raw, sensitive);
      const haystack = sensitive ? text : text.toLowerCase();
      const needle = sensitive ? raw : raw.toLowerCase();
      return trigger.match_type === 'exact' ? haystack.trim() === needle : haystack.includes(needle);
    });
  }
  if (trigger.type === 'tag_added') return Boolean(facts.tag_id && facts.tag_id === trigger.tag_id);
  if (trigger.type === 'dental_event') return Boolean(facts.dental_event && facts.dental_event === trigger.event);
  return true;
}

export interface ConditionFacts {
  tags: ReadonlySet<string>;
  contact: Record<string, unknown>;
  message_text: string;
  now: Date;
}

function minutesInKolkata(now: Date): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const value = (type: string) => Number(parts.find(part => part.type === type)?.value ?? 0);
  return value('hour') * 60 + value('minute');
}

export function evaluateCondition(node: Extract<ProgramNode, { type: 'condition' }>, facts: ConditionFacts): boolean {
  switch (node.subject) {
    case 'tag_presence': return facts.tags.has(node.operand);
    case 'contact_field': {
      const value = facts.contact[node.operand];
      return value != null && String(value) === node.value;
    }
    case 'message_content': return facts.message_text.toLowerCase().includes(node.value.toLowerCase());
    case 'time_of_day': {
      const [from, to] = node.operand.split('-').map(part => Number(part.slice(0, 2)) * 60 + Number(part.slice(3)));
      const at = minutesInKolkata(facts.now);
      return from <= to ? at >= from && at < to : at >= from || at < to;
    }
    default: return false;
  }
}

export function firstName(contact: Record<string, unknown>): string {
  const name = typeof contact.name === 'string' ? contact.name.trim().split(/\s+/)[0] ?? '' : '';
  return name && name.length <= 40 && !CONTROL.test(name) && !/https?:|www\./i.test(name) ? name : 'there';
}

export function renderText(text: string, contact: Record<string, unknown>): string {
  return text.replace(PLACEHOLDER, () => firstName(contact));
}

// ------------------------------------------------------------
// Preview: the path a program takes for synthetic facts. No side effects.
// ------------------------------------------------------------

export interface PreviewStep { node: string; type: ProgramNode['type']; outcome: string }

export function previewProgram(program: Program, facts: ConditionFacts): PreviewStep[] {
  const out: PreviewStep[] = [];
  let cursor = program.entry;
  while (cursor && out.length < RUN_LIMITS.steps) {
    const node = program.nodes[cursor];
    if (!node) break;
    if (node.type === 'condition') {
      const taken = evaluateCondition(node, facts);
      out.push({ node: cursor, type: node.type, outcome: taken ? 'yes' : 'no' });
      cursor = taken ? node.yes : node.no;
      continue;
    }
    const outcome = node.type === 'send_text' ? `would send text: ${renderText(node.text, facts.contact)}`
      : node.type === 'send_template' ? `would send template ${node.template_name} (${node.language})`
      : node.type === 'send_flow' ? 'would send the appointment request form'
      : node.type === 'wait' ? `would wait ${node.minutes} minutes`
      : `would ${node.type.replace('_', ' ')}`;
    out.push({ node: cursor, type: node.type, outcome });
    cursor = node.next;
  }
  return out;
}
