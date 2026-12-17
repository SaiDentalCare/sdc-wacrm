// In-memory stand-in for the Supabase query builder, covering only the
// calls the KareOps Connect modules make. Test-only; imported by *.test.ts.
import type { SupabaseClient } from '@supabase/supabase-js';

type Row = Record<string, unknown>;

const UNIQUE: Record<string, string[]> = {
  sdc_send_reservations: ['account_id', 'idempotency_key'],
};

const RESERVATION_DEFAULTS: Row = {
  lease_expires_at: null,
  attempt_count: 1,
  conversation_id: null,
  contact_id: null,
  message_id: null,
  whatsapp_message_id: null,
  contact_created: null,
  error_code: null,
  error_status: null,
  error_message: null,
  released_at: null,
  released_by_key_id: null,
};

export function fakeDb(tables: Record<string, Row[]> = {}) {
  let seq = 0;
  class Query {
    private filters: ((row: Row) => boolean)[] = [];
    private action: 'select' | 'insert' | 'update' | 'delete' = 'select';
    private payload: Row = {};
    constructor(private table: string) {}
    private rows() {
      return (tables[this.table] ??= []);
    }
    select() { return this; }
    insert(row: Row) { this.action = 'insert'; this.payload = row; return this; }
    update(patch: Row) { this.action = 'update'; this.payload = patch; return this; }
    delete() { this.action = 'delete'; return this; }
    eq(c: string, v: unknown) { this.filters.push((r) => r[c] === v); return this; }
    in(c: string, vs: unknown[]) { this.filters.push((r) => vs.includes(r[c])); return this; }
    lt(c: string, v: string) { this.filters.push((r) => r[c] != null && String(r[c]) < v); return this; }
    limit() { return this; }
    private async exec(): Promise<{ data: Row[] | null; error: { code: string } | null }> {
      if (this.action === 'insert') {
        const keys = UNIQUE[this.table];
        if (keys && this.rows().some((r) => keys.every((k) => r[k] === this.payload[k]))) {
          return { data: null, error: { code: '23505' } };
        }
        const now = new Date().toISOString();
        const row = {
          ...(this.table === 'sdc_send_reservations' ? RESERVATION_DEFAULTS : {}),
          id: `row-${++seq}`,
          created_at: now,
          updated_at: now,
          ...this.payload,
        };
        this.rows().push(row);
        return { data: [{ ...row }], error: null };
      }
      const hit = this.rows().filter((r) => this.filters.every((f) => f(r)));
      if (this.action === 'update') hit.forEach((r) => Object.assign(r, this.payload));
      if (this.action === 'delete') tables[this.table] = this.rows().filter((r) => !hit.includes(r));
      return { data: hit.map((r) => ({ ...r })), error: null };
    }
    maybeSingle() {
      return this.exec().then(({ data, error }) => ({ data: data?.[0] ?? null, error }));
    }
    then<T>(resolve: (v: { data: Row[] | null; error: { code: string } | null }) => T, reject?: (e: unknown) => T) {
      return this.exec().then(resolve, reject);
    }
  }
  const db = { from: (table: string) => new Query(table) };
  return { db: db as unknown as SupabaseClient, tables };
}
