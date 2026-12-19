// KareOps Connect (SDC Phase 6B.4): welcome automation safeguards.
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import {
  INACTIVITY_MS,
  WELCOME_REFERENCE,
  assertWelcomeAllowed,
  inactiveLongEnough,
  inboundWelcomeHints,
  staffHandling,
  welcomeAutomationEnabled,
  welcomeTextAllowed,
} from './welcome';
import { KareOpsPolicyError } from './policy';

type Row = Record<string, unknown>;

/** A small query-builder fake covering the reads welcome.ts makes. */
function db(tables: Record<string, Row[]>, failOn?: string) {
  class Q {
    private filters: ((r: Row) => boolean)[] = [];
    private orderBy: { col: string; asc: boolean } | null = null;
    private max = Infinity;
    private payload: Row | null = null;
    constructor(private table: string) {}
    select() { return this; }
    insert(row: Row) { this.payload = row; return this; }
    eq(c: string, v: unknown) { this.filters.push((r) => r[c] === v); return this; }
    neq(c: string, v: unknown) { this.filters.push((r) => r[c] !== v); return this; }
    lt(c: string, v: string) { this.filters.push((r) => String(r[c]) < v); return this; }
    gte(c: string, v: string) { this.filters.push((r) => String(r[c]) >= v); return this; }
    like(c: string, pattern: string) {
      const prefix = pattern.replace(/%$/, '');
      this.filters.push((r) => typeof r[c] === 'string' && (r[c] as string).startsWith(prefix));
      return this;
    }
    order(col: string, o: { ascending: boolean }) { this.orderBy = { col, asc: o.ascending }; return this; }
    limit(n: number) { this.max = n; return this; }
    private rows() {
      let rows = (tables[this.table] ?? []).filter((r) => this.filters.every((f) => f(r)));
      if (this.orderBy) {
        const { col, asc } = this.orderBy;
        rows = [...rows].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (asc ? 1 : -1));
      }
      return rows.slice(0, this.max);
    }
    async maybeSingle() {
      if (failOn === this.table) return { data: null, error: { message: 'x' } };
      return { data: this.rows()[0] ?? null, error: null };
    }
    then(resolve: (v: unknown) => void, reject: (e: unknown) => void) {
      if (this.payload) {
        // Unique (account_id, idempotency_key), checked and written in one step like Postgres.
        const rows = (tables[this.table] ??= []);
        const row = this.payload;
        const clash = rows.some((r) => r.account_id === row.account_id && r.idempotency_key === row.idempotency_key);
        if (!clash) rows.push({ ...row });
        return Promise.resolve({ data: null, error: failOn === this.table ? { code: 'XX000' } : clash ? { code: '23505' } : null }).then(resolve, reject);
      }
      const result = failOn === this.table ? { data: null, error: { message: 'x' } } : { data: this.rows(), error: null };
      return Promise.resolve(result).then(resolve, reject);
    }
  }
  return { from: (t: string) => new Q(t) } as unknown as SupabaseClient;
}

const NOW = Date.parse('2026-12-19T10:00:00.000Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const ON = { KAREOPS_WELCOME_AUTOMATION: 'enabled', KAREOPS_AUTOMATED_MESSAGING: 'enabled', KAREOPS_WELCOME_LINK_ORIGINS: 'https://app.saidentalcare.in' };
const REQ = { accountId: 'a1', contactId: 'c1', conversationId: 'cv1', triggerMessageId: 'wamid.T', callerKey: 'sdcw:aaaaaaaaaaaaaaaaaaaaaaaa:000000000000000000000001' };

function world(overrides: { messages?: Row[]; conversation?: Row } = {}) {
  return {
    conversations: [{ id: 'cv1', contact_id: 'c1', account_id: 'a1', assigned_agent_id: null, ...overrides.conversation }],
    messages: overrides.messages ?? [
      { id: 'm0', conversation_id: 'cv1', message_id: 'wamid.OLD', sender_type: 'customer', created_at: iso(3 * INACTIVITY_MS), content_type: 'text', content_text: 'hi', error_code: null },
      { id: 'm1', conversation_id: 'cv1', message_id: 'wamid.T', sender_type: 'customer', created_at: iso(60_000), content_type: 'text', content_text: 'Hello', error_code: null },
    ],
  };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'allowed';
  } catch (err) {
    expect(err).toBeInstanceOf(KareOpsPolicyError);
    return (err as KareOpsPolicyError).code;
  }
}

describe('welcome activation', () => {
  it('needs BOTH the global automation lock and the dedicated welcome switch', async () => {
    expect(welcomeAutomationEnabled({})).toBe(false);
    expect(welcomeAutomationEnabled({ KAREOPS_WELCOME_AUTOMATION: 'enabled' })).toBe(false);
    expect(welcomeAutomationEnabled({ KAREOPS_AUTOMATED_MESSAGING: 'enabled' })).toBe(false);
    expect(welcomeAutomationEnabled({ KAREOPS_AUTOMATED_MESSAGING: 'enabled', KAREOPS_WELCOME_AUTOMATION: 'true' })).toBe(false);
    expect(welcomeAutomationEnabled(ON)).toBe(true);
    for (const env of [{}, { KAREOPS_WELCOME_AUTOMATION: 'enabled' }, { KAREOPS_AUTOMATED_MESSAGING: 'enabled' }]) {
      expect(await refusal(assertWelcomeAllowed(db(world()), REQ, { env, now: NOW }))).toBe('welcome_disabled');
    }
  });

  it('the welcome switch is read only by the welcome code, so it enables no other automation', () => {
    const root = path.join(__dirname, '..', '..');
    const users: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && readFileSync(full, 'utf8').includes('KAREOPS_WELCOME_AUTOMATION')) users.push(path.relative(root, full));
      }
    };
    walk(root);
    expect(users).toEqual([path.join('lib', 'sdc', 'welcome.ts')]);
  });
});

describe('assertWelcomeAllowed', () => {
  it('allows the first message after 24 hours of inactivity', async () => {
    expect(await refusal(assertWelcomeAllowed(db(world()), REQ, { env: ON, now: NOW }))).toBe('allowed');
  });

  it('allows a brand-new contact (no earlier message)', async () => {
    const w = world();
    w.messages = w.messages.filter((m) => m.message_id === 'wamid.T');
    expect(await refusal(assertWelcomeAllowed(db(w), REQ, { env: ON, now: NOW }))).toBe('allowed');
  });

  it('refuses when the previous genuine inbound was less than 24 hours earlier', async () => {
    const w = world();
    w.messages[0].created_at = iso(INACTIVITY_MS) // 24 h before now = 23 h 59 min before the trigger;
    expect(await refusal(assertWelcomeAllowed(db(w), REQ, { env: ON, now: NOW }))).toBe('welcome_not_eligible');
  });

  it('ignores outgoing messages when measuring inactivity', async () => {
    const w = world();
    w.messages.push({ id: 'm2', conversation_id: 'cv1', message_id: 'wamid.OUT', sender_type: 'agent', created_at: iso(2 * INACTIVITY_MS), status: 'read', sdc_client_reference: null });
    expect(await refusal(assertWelcomeAllowed(db(w), REQ, { env: ON, now: NOW }))).toBe('allowed');
  });

  it('refuses a conversation of another contact or account', async () => {
    expect(await refusal(assertWelcomeAllowed(db(world({ conversation: { contact_id: 'c2' } })), REQ, { env: ON, now: NOW }))).toBe('welcome_not_eligible');
    expect(await refusal(assertWelcomeAllowed(db(world({ conversation: { account_id: 'a2' } })), REQ, { env: ON, now: NOW }))).toBe('welcome_not_eligible');
  });

  it('refuses an unknown trigger, an outgoing trigger, STOP/START and unsupported messages', async () => {
    expect(await refusal(assertWelcomeAllowed(db(world()), { ...REQ, triggerMessageId: 'wamid.NOPE' }, { env: ON, now: NOW }))).toBe('welcome_not_eligible');
    for (const patch of [{ sender_type: 'agent' }, { content_text: 'STOP' }, { content_text: 'start' }, { error_code: 131051 }, { content_type: 'template' }]) {
      const w = world();
      Object.assign(w.messages[1], patch);
      expect(await refusal(assertWelcomeAllowed(db(w), REQ, { env: ON, now: NOW }))).toBe('welcome_not_eligible');
    }
  });

  it('refuses a stale trigger', async () => {
    const w = world();
    w.messages[1].created_at = iso(31 * 60_000);
    expect(await refusal(assertWelcomeAllowed(db(w), REQ, { env: ON, now: NOW }))).toBe('welcome_stale');
  });

  it('refuses while staff are handling the conversation', async () => {
    expect(await refusal(assertWelcomeAllowed(db(world({ conversation: { assigned_agent_id: 'u1' } })), REQ, { env: ON, now: NOW }))).toBe('welcome_staff_handling');
    const w = world();
    w.messages.push({ id: 'm3', conversation_id: 'cv1', message_id: 'wamid.S', sender_type: 'agent', created_at: iso(2 * 60 * 60_000), status: 'sent', sdc_client_reference: null });
    expect(await refusal(assertWelcomeAllowed(db(w), REQ, { env: ON, now: NOW }))).toBe('welcome_staff_handling');
  });

  it('does not count a failed staff send or an earlier welcome as staff handling', async () => {
    const w = world();
    w.messages.push({ id: 'm3', conversation_id: 'cv1', message_id: 'wamid.S', sender_type: 'agent', created_at: iso(2 * 60 * 60_000), status: 'failed', sdc_client_reference: null });
    expect(await staffHandling(db(w), { id: 'cv1' }, NOW)).toBe(false);
    w.messages.push({ id: 'm4', conversation_id: 'cv1', message_id: 'wamid.W', sender_type: 'agent', created_at: iso(2 * 60 * 60_000), status: 'read', sdc_client_reference: 'sdcw:aaaaaaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbbbbbb' });
    expect(await staffHandling(db(w), { id: 'cv1' }, NOW)).toBe(false);
  });

  it('refuses a second welcome within 24 hours (cooldown)', async () => {
    const w = world();
    w.messages.push({ id: 'm4', conversation_id: 'cv1', message_id: 'wamid.W', sender_type: 'agent', created_at: iso(30_000), status: 'sent', sdc_client_reference: 'sdcw:aaaaaaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbbbbbb' });
    expect(await refusal(assertWelcomeAllowed(db(w), REQ, { env: ON, now: NOW }))).toBe('welcome_already_sent');
  });

  it('atomic period guard: concurrent requests with different keys send at most one welcome; the same key may retry', async () => {
    const shared = world();
    const keys = Array.from({ length: 6 }, (_, i) => `sdcw:aaaaaaaaaaaaaaaaaaaaaaaa:${String(i + 1).padStart(24, '0')}`);
    const results = await Promise.all(keys.map((callerKey) => refusal(assertWelcomeAllowed(db(shared), { ...REQ, callerKey }, { env: ON, now: NOW }))));
    expect(results.filter((r) => r === 'allowed')).toHaveLength(1);
    expect(results.filter((r) => r === 'welcome_already_sent')).toHaveLength(5);
    const winner = keys[results.indexOf('allowed')];
    // The owner retries (for example after a transient refusal): still allowed, no second guard row.
    expect(await refusal(assertWelcomeAllowed(db(shared), { ...REQ, callerKey: winner }, { env: ON, now: NOW }))).toBe('allowed');
    expect((shared as Record<string, Row[]>).sdc_send_reservations).toHaveLength(1);
    expect((shared as Record<string, Row[]>).sdc_send_reservations[0]).toMatchObject({ idempotency_key: `sdcw-guard:cv1:${iso(3 * INACTIVITY_MS)}`, request_hash: winner, error_code: 'welcome_guard' });
  });

  it('the guard fails closed when the reservation store is unavailable', async () => {
    expect(await refusal(assertWelcomeAllowed(db(world(), 'sdc_send_reservations'), REQ, { env: ON, now: NOW }))).toBe('welcome_unverifiable');
  });

  it('fails closed when a read fails', async () => {
    expect(await refusal(assertWelcomeAllowed(db(world(), 'conversations'), REQ, { env: ON, now: NOW }))).toBe('welcome_unverifiable');
    expect(await refusal(assertWelcomeAllowed(db(world(), 'messages'), REQ, { env: ON, now: NOW }))).toBe('welcome_unverifiable');
  });
});

describe('welcome text: not an open sender', () => {
  const portal = 'https://app.saidentalcare.in/portal';
  const book = 'https://app.saidentalcare.in/portal/book';
  it('allows only the allowlisted portal entry (once) and booking page (at most once)', () => {
    expect(welcomeTextAllowed(`Welcome!\nBook: ${book}\nPortal: ${portal}.\nCall +91 40 0000 0000.`, ON)).toBe(true);
    expect(welcomeTextAllowed(`Welcome! Portal: ${portal}`, ON)).toBe(true);
    for (const text of [
      'Hello, no portal link at all',
      `Portal ${portal} and again ${portal}`,
      `Portal ${portal} book ${book} book ${book}`,
      `Portal ${portal}?t=abc`,
      `Portal ${portal}#t=secret`,
      `Portal ${portal}/records/1`,
      `Portal https://evil.example/portal`,
      `Portal http://app.saidentalcare.in/portal`,
      `Portal ${portal} and visit www.evil.com`,
      `Portal ${portal} and evil.in`,
      `Portal ${portal} //evil.example`,
      `Portal ${portal}\u0007`,
    ]) expect(welcomeTextAllowed(text, ON), text).toBe(false);
    expect(welcomeTextAllowed(`Portal ${portal}`, { ...ON, KAREOPS_WELCOME_LINK_ORIGINS: '' }), 'no allowlist').toBe(false);
  });
});

describe('inactivity rule', () => {
  it('needs at least 24 hours between genuine inbound messages', () => {
    const at = '2026-12-19T10:00:00.000Z';
    expect(inactiveLongEnough(null, at)).toBe(true);
    expect(inactiveLongEnough('2026-12-18T10:00:00.000Z', at)).toBe(true);
    expect(inactiveLongEnough('2026-12-18T10:00:00.001Z', at)).toBe(false);
    expect(inactiveLongEnough('garbage', at)).toBe(false);
  });

  it('accepts only sdcw client references', () => {
    expect(WELCOME_REFERENCE.test('sdcw:aaaaaaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbbbbbb')).toBe(true);
    expect(WELCOME_REFERENCE.test('sdc:aaaaaaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbbbbbb')).toBe(false);
  });
});

describe('inboundWelcomeHints (sdc.contact.inbound)', () => {
  const base = { conversation: { id: 'cv1' }, messageId: 'wamid.T', messageType: 'text', receivedAt: iso(60_000), consentKeyword: false, unsupported: false };

  it('reports the previous inbound read excluding this message, content-free', async () => {
    const hints = await inboundWelcomeHints(db(world()), base);
    expect(hints).toEqual({
      whatsapp_message_id: 'wamid.T',
      message_type: 'text',
      previous_inbound_at: iso(3 * INACTIVITY_MS),
      previous_inbound_verified: true,
      consent_keyword: false,
      unsupported: false,
      staff_handling: false,
    });
    expect(JSON.stringify(hints)).not.toMatch(/Hello|content_text|phone/);
  });

  it('skips the staff read when the message cannot trigger a welcome', async () => {
    const hints = await inboundWelcomeHints(db(world()), { ...base, consentKeyword: true });
    expect(hints.staff_handling).toBeNull();
  });

  it('never throws; a failed read is reported as unverified', async () => {
    const hints = await inboundWelcomeHints(db(world(), 'messages'), base);
    expect(hints.previous_inbound_verified).toBe(false);
    expect(hints.previous_inbound_at).toBeNull();
    const broken = { from: () => { throw new Error('boom'); } } as unknown as SupabaseClient;
    expect((await inboundWelcomeHints(broken, base)).previous_inbound_verified).toBe(false);
  });
});
