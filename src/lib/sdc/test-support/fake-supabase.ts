// KareOps Connect (SDC 9E/9F) — an in-memory Supabase query-builder fake for tests only.
//
// Covers the PostgREST surface the workflow runtime, Meta Flow modules and send-reservation core use:
// select (count/head), insert, update, upsert (onConflict, ignoreDuplicates), delete, eq/neq/in/lt/lte/
// gt/gte/is/contains filters, order, limit, maybeSingle/single and thenable results. Unique constraints
// (optionally partial) fail a statement with 23505 like Postgres, and every call resolves asynchronously
// so concurrent callers interleave at their awaits as they would against a real database.
import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

export type Row = Record<string, unknown>;
export interface Unique { cols: string[]; where?: (row: Row) => boolean }
export interface FakeOptions {
  uniques?: Record<string, Unique[]>;
  defaults?: Record<string, () => Row>;
  /** `table` or `table:operation` (select | insert | update | upsert | delete) to fail with a generic error. */
  fail?: Set<string>;
}

type Op = 'select' | 'insert' | 'update' | 'upsert' | 'delete';
type Filter = (row: Row) => boolean;

const compare = (a: unknown, b: unknown) => {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
};

export function fakeSupabase(tables: Record<string, Row[]>, options: FakeOptions = {}) {
  const uniques = options.uniques ?? {};
  const rowsOf = (table: string) => (tables[table] ??= []);
  const fails = (table: string, op: Op) => options.fail?.has(table) || options.fail?.has(`${table}:${op}`);
  const violates = (table: string, candidate: Row, ignore: Row[]) => (uniques[table] ?? []).some(({ cols, where }) => {
    if (where && !where(candidate)) return false;
    return rowsOf(table).some(row => !ignore.includes(row) && (!where || where(row)) &&
      cols.every(col => row[col] !== undefined && row[col] !== null && row[col] === candidate[col]));
  });

  class Query {
    private op: Op = 'select';
    private filters: Filter[] = [];
    private sort: { col: string; asc: boolean }[] = [];
    private max = Infinity;
    private returning = false;
    private head = false;
    private counted = false;
    private payload: Row | Row[] | null = null;
    private conflict: { cols: string[]; ignore: boolean } | null = null;
    constructor(private table: string) {}

    select(_cols?: string, opts?: { count?: string; head?: boolean }) {
      if (this.op === 'select') { this.head = opts?.head === true; this.counted = Boolean(opts?.count); } else this.returning = true;
      return this;
    }
    insert(payload: Row | Row[]) { this.op = 'insert'; this.payload = payload; return this; }
    update(patch: Row) { this.op = 'update'; this.payload = patch; return this; }
    upsert(payload: Row | Row[], opts: { onConflict?: string; ignoreDuplicates?: boolean } = {}) {
      this.op = 'upsert'; this.payload = payload;
      this.conflict = { cols: (opts.onConflict ?? 'id').split(',').map(c => c.trim()), ignore: opts.ignoreDuplicates === true };
      return this;
    }
    delete() { this.op = 'delete'; return this; }
    eq(col: string, value: unknown) { this.filters.push(row => row[col] === value); return this; }
    neq(col: string, value: unknown) { this.filters.push(row => row[col] !== value); return this; }
    in(col: string, values: unknown[]) { this.filters.push(row => values.includes(row[col])); return this; }
    lt(col: string, value: unknown) { this.filters.push(row => row[col] != null && compare(row[col], value) < 0); return this; }
    lte(col: string, value: unknown) { this.filters.push(row => row[col] != null && compare(row[col], value) <= 0); return this; }
    gt(col: string, value: unknown) { this.filters.push(row => row[col] != null && compare(row[col], value) > 0); return this; }
    gte(col: string, value: unknown) { this.filters.push(row => row[col] != null && compare(row[col], value) >= 0); return this; }
    is(col: string, value: unknown) { this.filters.push(row => (row[col] ?? null) === value); return this; }
    contains(col: string, values: unknown[]) {
      this.filters.push(row => Array.isArray(row[col]) && values.every(v => (row[col] as unknown[]).includes(v)));
      return this;
    }
    order(col: string, opts: { ascending?: boolean } = {}) { this.sort.push({ col, asc: opts.ascending !== false }); return this; }
    limit(n: number) { this.max = n; return this; }

    private matching(): Row[] {
      let rows = rowsOf(this.table).filter(row => this.filters.every(f => f(row)));
      if (this.sort.length) {
        rows = [...rows].sort((a, b) => {
          for (const { col, asc } of this.sort) { const c = compare(a[col], b[col]); if (c) return asc ? c : -c; }
          return 0;
        });
      }
      return rows.slice(0, this.max);
    }

    private prepare(row: Row): Row {
      const now = new Date().toISOString();
      return { id: randomUUID(), created_at: now, updated_at: now, ...(options.defaults?.[this.table]?.() ?? {}), ...row };
    }

    private execute(): { data: unknown; error: { code?: string; message: string } | null; count?: number | null } {
      if (fails(this.table, this.op)) return { data: null, error: { code: 'XX000', message: 'unavailable' } };
      const out = (rows: Row[]) => ({ data: this.returning ? rows.map(r => ({ ...r })) : null, error: null });
      switch (this.op) {
        case 'select': {
          const rows = this.matching();
          if (this.head) return { data: null, error: null, count: rows.length };
          return { data: rows.map(r => ({ ...r })), error: null, ...(this.counted ? { count: rows.length } : {}) };
        }
        case 'insert': {
          const list = (Array.isArray(this.payload) ? this.payload : [this.payload as Row]).map(r => this.prepare(r));
          const staged: Row[] = [];
          for (const row of list) {
            if (violates(this.table, row, []) || staged.some(other => (uniques[this.table] ?? []).some(({ cols, where }) =>
              (!where || (where(row) && where(other))) && cols.every(c => row[c] != null && row[c] === other[c])))) {
              return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
            }
            staged.push(row);
          }
          rowsOf(this.table).push(...staged);
          return out(staged);
        }
        case 'update': {
          const targets = rowsOf(this.table).filter(row => this.filters.every(f => f(row)));
          for (const row of targets) {
            if (violates(this.table, { ...row, ...(this.payload as Row) }, [row])) return { data: null, error: { code: '23505', message: 'duplicate key' } };
          }
          for (const row of targets) Object.assign(row, this.payload as Row);
          return out(targets);
        }
        case 'upsert': {
          const list = Array.isArray(this.payload) ? this.payload : [this.payload as Row];
          const written: Row[] = [];
          for (const input of list) {
            const existing = rowsOf(this.table).find(row => this.conflict!.cols.every(c => row[c] === input[c]));
            if (existing) {
              if (this.conflict!.ignore) continue;
              Object.assign(existing, input);
              written.push(existing);
            } else {
              const row = this.prepare(input);
              if (violates(this.table, row, [])) return { data: null, error: { code: '23505', message: 'duplicate key' } };
              rowsOf(this.table).push(row);
              written.push(row);
            }
          }
          return out(written);
        }
        case 'delete': {
          const keep = rowsOf(this.table).filter(row => !this.filters.every(f => f(row)));
          const removed = rowsOf(this.table).filter(row => this.filters.every(f => f(row)));
          tables[this.table] = keep;
          return out(removed);
        }
      }
    }

    async maybeSingle() {
      await Promise.resolve();
      const result = this.execute();
      if (result.error) return { data: null, error: result.error };
      const rows = (result.data as Row[] | null) ?? [];
      if (rows.length > 1) return { data: null, error: { code: 'PGRST116', message: 'multiple rows' } };
      return { data: rows[0] ?? null, error: null };
    }
    async single() {
      const result = await this.maybeSingle();
      return result.data || result.error ? result : { data: null, error: { code: 'PGRST116', message: 'no rows' } };
    }
    then<T>(resolve: (value: ReturnType<Query['execute']>) => T, reject?: (err: unknown) => T) {
      return Promise.resolve().then(() => this.execute()).then(resolve, reject);
    }
  }

  const db = { from: (table: string) => new Query(table) } as unknown as SupabaseClient;
  return { db, tables };
}

/** The unique and partial-unique constraints of sdc_003 and sdc_008 that the runtime depends on. */
export const SDC_UNIQUES: Record<string, Unique[]> = {
  sdc_send_reservations: [{ cols: ['account_id', 'idempotency_key'] }],
  sdc_workflow_versions: [{ cols: ['automation_id', 'version'] }, { cols: ['automation_id'], where: r => r.status === 'published' }],
  sdc_workflow_events: [{ cols: ['account_id', 'event_key', 'trigger_type'] }],
  sdc_workflow_runs: [
    { cols: ['automation_id', 'event_id'] },
    { cols: ['automation_id', 'contact_id'], where: r => ['queued', 'running', 'waiting'].includes(String(r.status)) },
  ],
  sdc_meta_flow_definitions: [{ cols: ['account_id', 'flow_kind'], where: r => r.status === 'published' }],
  sdc_meta_flow_sessions: [{ cols: ['token_hash'] }],
  sdc_meta_flow_responses: [{ cols: ['session_id', 'kind', 'request_digest'] }],
  contact_tags: [{ cols: ['contact_id', 'tag_id'] }],
  // SDC 9H (sdc_011).
  sdc_campaign_settings: [{ cols: ['account_id'] }],
  sdc_campaign_recipients: [{ cols: ['request_key'] }, { cols: ['campaign_id', 'revision', 'contact_id'] }],
  sdc_marketing_consent: [{ cols: ['account_id', 'contact_id'] }],
};

export const SDC_DEFAULTS: Record<string, () => Row> = {
  sdc_send_reservations: () => ({ attempt_count: 1, conversation_id: null, contact_id: null, message_id: null, whatsapp_message_id: null,
    contact_created: false, error_code: null, error_status: null, error_message: null, released_at: null }),
  sdc_workflow_runs: () => ({ fence: 0, steps_executed: 0, messages_sent: 0, history: [], lease_owner: null, lease_expires_at: null, end_reason: null }),
  sdc_meta_flow_sessions: () => ({ seq: 0, screen: null, failure_code: null, submitted_at: null, completed_at: null }),
  sdc_campaign_settings: () => ({ paused: false, paused_at: null, paused_by: null, segment_tag_ids: [], frequency_days: 7,
    dispatch_owner: null, dispatch_until: null, dispatch_fence: 0 }),
  sdc_campaigns: () => ({ scheduled_at: null, execution: null, approved_revision: null, approval_hash: null, audience_hash: null,
    approved_by: null, approved_at: null, eligible_count: null, exclusions: null, unit_micros: null, max_spend_micros: null,
    rate_card_ref: null, sender_phone_number_id: null, started_at: null, paused_at: null, pause_reason: null, completed_at: null,
    cancelled_at: null, end_reason: null, spend_limit_micros: null }),
  sdc_campaign_recipients: () => ({ reason: null, fence: 0, lease_owner: null, lease_expires_at: null, message_id: null,
    whatsapp_message_id: null, claimed_at: null, submitted_at: null, delivered_at: null, read_at: null, finished_at: null }),
};
