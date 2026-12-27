// ============================================================
// KareOps Connect (SDC Phase 9E) — workflow lifecycle: draft → preview → publish → enable/disable → retire.
//
// The draft is the existing automation (builder). Publishing validates it against the SDC allowlist with this
// account's tags, members, approved utility templates (each bound by its synced content hash) and allowed
// portal origins, and stores an immutable numbered version. Publishing the same program again is a no-op.
// A new version supersedes the previous one: runs already started keep their own version. Retiring cancels
// queued and waiting runs. Enable/disable is the automation's existing `is_active` toggle.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { fetchAccountTemplates } from '@/lib/settings/account-catalog';
import { publicTemplateProblem, serializeTemplate } from '@/lib/sdc/public-send-guards';
import { welcomeLinkOrigins } from '@/lib/sdc/welcome';
import { cancelActiveRuns } from './runtime';
import { compileWorkflow, previewProgram, type CompileResult, type DraftStep, type Program, type TemplateBinding } from './program';

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

export class WorkflowError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409, readonly issues: unknown[] = []) { super(message); this.name = 'WorkflowError'; }
}

const VERSION_COLUMNS = 'id, version, status, content_hash, published_at, published_by, retired_at';

async function loadAutomation(db: SupabaseClient, accountId: string, automationId: string) {
  const { data: automation } = await db.from('automations').select('id, account_id, name, trigger_type, trigger_config, is_active')
    .eq('id', automationId).eq('account_id', accountId).maybeSingle();
  if (!automation) throw new WorkflowError('not_found', 'Workflow not found.', 404);
  const { data: steps, error } = await db.from('automation_steps').select('id, parent_step_id, branch, step_type, step_config, position').eq('automation_id', automationId);
  if (error) throw new WorkflowError('unavailable', 'The workflow steps could not be read.', 503);
  return { automation: automation as Row, steps: ((steps as Row[] | null) ?? []) as unknown as DraftStep[] };
}

export async function compileDraft(db: SupabaseClient, accountId: string, automationId: string, env: Env = process.env): Promise<CompileResult> {
  const { automation, steps } = await loadAutomation(db, accountId, automationId);
  const [templateRows, { data: tags }, { data: members }] = await Promise.all([
    fetchAccountTemplates(db, accountId).catch(() => []),
    db.from('tags').select('id').eq('account_id', accountId),
    db.from('profiles').select('user_id').eq('account_id', accountId),
  ]);
  const templates = new Map<string, TemplateBinding>();
  for (const row of templateRows) {
    const view = serializeTemplate(row);
    if (publicTemplateProblem(row) || view.body_param_count < 0 || view.header_has_variables || view.has_dynamic_buttons || !view.language) continue;
    templates.set(`${view.name}:${view.language}`, { name: view.name, language: view.language, content_hash: view.content_hash, body_params: view.body_param_count });
  }
  return compileWorkflow({
    trigger_type: String(automation.trigger_type),
    trigger_config: (automation.trigger_config as Row | null) ?? {},
    steps,
    templates,
    tags: new Set(((tags as Row[] | null) ?? []).map(row => String(row.id))),
    members: new Set(((members as Row[] | null) ?? []).map(row => String(row.user_id))),
    linkOrigins: welcomeLinkOrigins(env),
  });
}

export async function workflowState(db: SupabaseClient, accountId: string, automationId: string, env: Env = process.env) {
  const compiled = await compileDraft(db, accountId, automationId, env);
  const { data: versions } = await db.from('sdc_workflow_versions').select(VERSION_COLUMNS).eq('account_id', accountId)
    .eq('automation_id', automationId).order('version', { ascending: false }).limit(10);
  const list = (versions as Row[] | null) ?? [];
  const current = list.find(row => row.status === 'published') ?? null;
  return {
    current,
    versions: list,
    draft: compiled.ok
      ? { valid: true, issues: [], content_hash: compiled.hash, matches_published: current?.content_hash === compiled.hash }
      : { valid: false, issues: compiled.issues, content_hash: null, matches_published: false },
  };
}

export async function publishWorkflow(db: SupabaseClient, accountId: string, userId: string, automationId: string, options: { env?: Env; now?: Date } = {}) {
  const now = options.now ?? new Date();
  const compiled = await compileDraft(db, accountId, automationId, options.env);
  if (!compiled.ok) throw new WorkflowError('workflow_invalid', 'The workflow cannot be published until these problems are fixed.', 422, compiled.issues);
  const { data: rows } = await db.from('sdc_workflow_versions').select('id, version, status, content_hash').eq('account_id', accountId)
    .eq('automation_id', automationId).order('version', { ascending: false }).limit(1);
  const latest = ((rows as Row[] | null) ?? [])[0];
  const { data: current } = await db.from('sdc_workflow_versions').select(VERSION_COLUMNS).eq('account_id', accountId)
    .eq('automation_id', automationId).eq('status', 'published').maybeSingle();
  if (current && (current as Row).content_hash === compiled.hash) return { version: current as Row, unchanged: true };
  if (current) {
    await db.from('sdc_workflow_versions').update({ status: 'superseded' }).eq('id', String((current as Row).id)).eq('status', 'published');
  }
  const { data, error } = await db.from('sdc_workflow_versions').insert({
    account_id: accountId, automation_id: automationId, version: Number(latest?.version ?? 0) + 1, definition: compiled.program,
    content_hash: compiled.hash, status: 'published', published_by: userId, published_at: now.toISOString(),
  }).select(VERSION_COLUMNS).maybeSingle();
  if (error || !data) throw new WorkflowError('conflict', 'Another version was published at the same time. Refresh and try again.');
  return { version: data as Row, unchanged: false };
}

export async function retireWorkflow(db: SupabaseClient, accountId: string, automationId: string, now = new Date()) {
  await loadAutomation(db, accountId, automationId);
  const { data } = await db.from('sdc_workflow_versions').update({ status: 'retired', retired_at: now.toISOString() })
    .eq('account_id', accountId).eq('automation_id', automationId).in('status', ['published', 'superseded']).select('id');
  const cancelled = await cancelActiveRuns(db, { accountId, automationId }, 'workflow_retired', now);
  return { retired: ((data as Row[] | null) ?? []).length, cancelled };
}

/** Dry run of the draft (or the published version) against synthetic facts. No database writes, no sends. */
export async function previewWorkflow(db: SupabaseClient, accountId: string, automationId: string, sample: Row, env: Env = process.env) {
  const compiled = await compileDraft(db, accountId, automationId, env);
  let program: Program | null = compiled.ok ? compiled.program : null;
  if (!program) {
    const { data } = await db.from('sdc_workflow_versions').select('definition').eq('account_id', accountId).eq('automation_id', automationId).eq('status', 'published').maybeSingle();
    program = ((data as Row | null)?.definition as Program | undefined) ?? null;
  }
  if (!program) throw new WorkflowError('workflow_invalid', 'Fix the draft before previewing it.', 422, compiled.ok ? [] : compiled.issues);
  const at = typeof sample.at === 'string' && Number.isFinite(Date.parse(sample.at)) ? new Date(sample.at) : new Date();
  const tags = Array.isArray(sample.tags) ? sample.tags.filter((tag): tag is string => typeof tag === 'string').slice(0, 50) : [];
  return {
    source: compiled.ok ? 'draft' : 'published',
    steps: previewProgram(program, {
      tags: new Set(tags),
      contact: { name: typeof sample.contact_name === 'string' ? sample.contact_name.slice(0, 80) : 'Test Patient', email: '', company: '' },
      message_text: typeof sample.message_text === 'string' ? sample.message_text.slice(0, 1000) : '',
      now: at,
    }),
  };
}
