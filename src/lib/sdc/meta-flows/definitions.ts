// ============================================================
// KareOps Connect (SDC Phase 9F) — Meta-native Flow definitions.
//
// A definition binds a supported flow kind (`appointment_request`) to a Meta Flow id, with its message text and
// call to action. Versions are local and immutable once published:
//   draft      created by an Admin; never sent.
//   published  only after a read-only Meta sync (≤ 24 h old) shows the Flow PUBLISHED, with no validation
//              errors, owned by this account's WABA and pointing at this deployment's data endpoint.
//              Publishing retires the previous published version and cancels its open sessions.
//   retired    never sent; its open sessions are cancelled (their tokens answer 427).
// Meta is only read (GET /<waba>/flows). Nothing here creates, edits or publishes a Flow at Meta.
// In the simulation stage the sync is synthetic and makes no request.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { decrypt } from '@/lib/whatsapp/encryption';
import { metaApiBase } from '@/lib/whatsapp/meta-version';
import { hostedAcceptanceMode } from '@/lib/sdc/testing-mode';

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

export const FLOW_KINDS = ['appointment_request'] as const;
export type FlowKind = (typeof FLOW_KINDS)[number];
export const SYNC_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const ENDPOINT_PATH = '/api/sdc/meta-flows/endpoint';
const META_ID = /^[1-9][0-9]{0,39}$/;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export class FlowDefinitionError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) { super(message); this.name = 'FlowDefinitionError'; }
}

export const DEFINITION_COLUMNS = 'id, flow_kind, version, meta_flow_id, status, cta, body_text, meta_status, meta_validation_errors, meta_json_version, meta_endpoint_uri, meta_synced_at, created_at, published_at, retired_at';

export function expectedEndpointUri(env: Env = process.env): string | null {
  try {
    const url = new URL(String(env.NEXT_PUBLIC_SITE_URL ?? ''));
    return url.protocol === 'https:' ? `${url.origin}${ENDPOINT_PATH}` : null;
  } catch {
    return null;
  }
}

export async function listDefinitions(db: SupabaseClient, accountId: string) {
  const [{ data: definitions, error }, { data: sessions }, { data: responses }] = await Promise.all([
    db.from('sdc_meta_flow_definitions').select(DEFINITION_COLUMNS).eq('account_id', accountId).order('version', { ascending: false }).limit(20),
    db.from('sdc_meta_flow_sessions').select('id, definition_id, status, screen, failure_code, created_at, submitted_at, completed_at, expires_at')
      .eq('account_id', accountId).order('created_at', { ascending: false }).limit(25),
    // Response history: actions, screens and outcome codes only (no field values are ever stored).
    db.from('sdc_meta_flow_responses').select('session_id, kind, action, screen, outcome, code, created_at')
      .eq('account_id', accountId).order('created_at', { ascending: false }).limit(50),
  ]);
  if (error) throw new FlowDefinitionError('unavailable', 'Flow definitions are unavailable.', 503);
  return { definitions: (definitions as Row[] | null) ?? [], sessions: (sessions as Row[] | null) ?? [], responses: (responses as Row[] | null) ?? [] };
}

export async function createDraft(db: SupabaseClient, accountId: string, userId: string, input: Row) {
  const kind = String(input.flow_kind ?? '');
  const metaFlowId = String(input.meta_flow_id ?? '').trim();
  const cta = typeof input.cta === 'string' ? input.cta.trim() : '';
  const body = typeof input.body_text === 'string' ? input.body_text.trim() : '';
  if (!(FLOW_KINDS as readonly string[]).includes(kind)) throw new FlowDefinitionError('bad_request', 'Choose a supported Flow kind.', 400);
  if (!META_ID.test(metaFlowId)) throw new FlowDefinitionError('bad_request', 'Enter the numeric Meta Flow id.', 400);
  if (!cta || cta.length > 30 || CONTROL.test(cta) || /\p{Extended_Pictographic}/u.test(cta)) throw new FlowDefinitionError('bad_request', 'The button text must be 1-30 characters without emoji.', 400);
  if (!body || body.length > 1024 || CONTROL.test(body) || /https?:|www\./i.test(body)) throw new FlowDefinitionError('bad_request', 'The message text must be 1-1024 characters without links.', 400);
  const { data: latest } = await db.from('sdc_meta_flow_definitions').select('version').eq('account_id', accountId).eq('flow_kind', kind)
    .order('version', { ascending: false }).limit(1).maybeSingle();
  const version = Number((latest as Row | null)?.version ?? 0) + 1;
  const { data, error } = await db.from('sdc_meta_flow_definitions').insert({
    account_id: accountId, flow_kind: kind, version, meta_flow_id: metaFlowId, status: 'draft', cta, body_text: body, created_by: userId,
  }).select(DEFINITION_COLUMNS).maybeSingle();
  if (error || !data) throw new FlowDefinitionError(error?.code === '23505' ? 'conflict' : 'unavailable', 'The draft could not be saved. Refresh and try again.', error?.code === '23505' ? 409 : 503);
  return data as Row;
}

async function loadDefinition(db: SupabaseClient, accountId: string, id: string) {
  const { data } = await db.from('sdc_meta_flow_definitions').select(DEFINITION_COLUMNS).eq('id', id).eq('account_id', accountId).maybeSingle();
  if (!data) throw new FlowDefinitionError('not_found', 'Flow definition not found.', 404);
  return data as Row;
}

/** Read-only Meta metadata sync. Simulation: synthetic metadata, no request. */
export async function syncDefinition(db: SupabaseClient, accountId: string, id: string, options: { env?: Env; fetcher?: typeof fetch; now?: Date } = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const definition = await loadDefinition(db, accountId, id);
  let meta: Row | null;
  if (hostedAcceptanceMode(env) === 'simulation') {
    meta = { id: definition.meta_flow_id, status: 'PUBLISHED', validation_errors: [], json_version: 'simulated', endpoint_uri: expectedEndpointUri(env) };
  } else {
    const { data: config } = await db.from('whatsapp_config').select('waba_id, access_token').eq('account_id', accountId).maybeSingle();
    if (!config) throw new FlowDefinitionError('whatsapp_not_configured', 'WhatsApp is not configured for this account.', 409);
    const url = new URL(`${metaApiBase()}/${String((config as Row).waba_id)}/flows`);
    url.searchParams.set('fields', 'id,name,status,validation_errors,json_version,endpoint_uri');
    url.searchParams.set('limit', '100');
    try {
      const response = await (options.fetcher ?? fetch)(url, {
        headers: { Authorization: `Bearer ${decrypt(String((config as Row).access_token))}` },
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8_000),
      });
      const json = response.ok ? await response.json() as { data?: Row[] } : null;
      meta = json?.data?.find(flow => String(flow.id) === definition.meta_flow_id) ?? null;
    } catch {
      throw new FlowDefinitionError('meta_unavailable', 'Meta could not be reached. Nothing changed.', 503);
    }
    if (!meta) throw new FlowDefinitionError('flow_not_found', 'This Flow id is not on the account\'s WhatsApp Business Account.', 409);
  }
  const statuses = new Set(['DRAFT', 'PUBLISHED', 'DEPRECATED', 'BLOCKED', 'THROTTLED']);
  const patch = {
    meta_status: statuses.has(String(meta.status)) ? String(meta.status) : null,
    meta_validation_errors: Array.isArray(meta.validation_errors) ? meta.validation_errors.length : null,
    meta_json_version: typeof meta.json_version === 'string' ? meta.json_version.slice(0, 20) : null,
    meta_endpoint_uri: typeof meta.endpoint_uri === 'string' ? meta.endpoint_uri.slice(0, 300) : null,
    meta_synced_at: now.toISOString(),
  };
  const { data } = await db.from('sdc_meta_flow_definitions').update(patch).eq('id', id).eq('account_id', accountId).select(DEFINITION_COLUMNS).maybeSingle();
  return (data as Row | null) ?? { ...definition, ...patch };
}

async function cancelSessions(db: SupabaseClient, accountId: string, definitionId: string, now: Date) {
  await db.from('sdc_meta_flow_sessions').update({ status: 'cancelled', failure_code: 'definition_retired', updated_at: now.toISOString() })
    .eq('account_id', accountId).eq('definition_id', definitionId).in('status', ['issued', 'active']);
}

export function publishRefusal(definition: Row, env: Env = process.env, now = new Date()): string | null {
  if (definition.status !== 'draft') return 'Only a draft can be published.';
  const synced = Date.parse(String(definition.meta_synced_at ?? ''));
  if (!Number.isFinite(synced) || now.getTime() - synced > SYNC_MAX_AGE_MS) return 'Sync with Meta first (at most 24 hours before publishing).';
  if (definition.meta_status !== 'PUBLISHED') return 'The Flow must be PUBLISHED at Meta. Publish it in WhatsApp Manager first.';
  if (definition.meta_validation_errors !== 0) return 'Meta reports validation errors for this Flow.';
  const expected = expectedEndpointUri(env);
  if (!expected || definition.meta_endpoint_uri !== expected) return `The Flow's data endpoint must be ${expected ?? 'this deployment\'s https endpoint'}.`;
  return null;
}

export async function publishDefinition(db: SupabaseClient, accountId: string, id: string, options: { env?: Env; now?: Date } = {}) {
  const now = options.now ?? new Date();
  const definition = await loadDefinition(db, accountId, id);
  const refusal = publishRefusal(definition, options.env, now);
  if (refusal) throw new FlowDefinitionError('publish_refused', refusal);
  const { data: current } = await db.from('sdc_meta_flow_definitions').select('id').eq('account_id', accountId)
    .eq('flow_kind', String(definition.flow_kind)).eq('status', 'published').maybeSingle();
  if (current) {
    await db.from('sdc_meta_flow_definitions').update({ status: 'retired', retired_at: now.toISOString() }).eq('id', String((current as Row).id)).eq('account_id', accountId).eq('status', 'published');
    await cancelSessions(db, accountId, String((current as Row).id), now);
  }
  const { data, error } = await db.from('sdc_meta_flow_definitions').update({ status: 'published', published_at: now.toISOString() })
    .eq('id', id).eq('account_id', accountId).eq('status', 'draft').select(DEFINITION_COLUMNS).maybeSingle();
  if (error || !data) throw new FlowDefinitionError('conflict', 'Another version was published at the same time. Refresh and try again.');
  return data as Row;
}

export async function retireDefinition(db: SupabaseClient, accountId: string, id: string, now = new Date()) {
  const definition = await loadDefinition(db, accountId, id);
  if (definition.status === 'retired') return definition;
  const { data } = await db.from('sdc_meta_flow_definitions').update({ status: 'retired', retired_at: now.toISOString() })
    .eq('id', id).eq('account_id', accountId).neq('status', 'retired').select(DEFINITION_COLUMNS).maybeSingle();
  await cancelSessions(db, accountId, id, now);
  return (data as Row | null) ?? definition;
}

export async function publishedDefinition(db: SupabaseClient, accountId: string, kind: FlowKind): Promise<Row | null> {
  const { data } = await db.from('sdc_meta_flow_definitions').select(DEFINITION_COLUMNS).eq('account_id', accountId)
    .eq('flow_kind', kind).eq('status', 'published').maybeSingle();
  const row = data as Row | null;
  return row && row.meta_status === 'PUBLISHED' ? row : null;
}
