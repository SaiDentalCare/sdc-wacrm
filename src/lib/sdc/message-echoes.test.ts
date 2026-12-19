// KareOps Connect (Phase 3B) — WhatsApp Business app echoes are recorded as
// outgoing messages only: right account, right customer, once, in order,
// nothing sent, nothing triggered.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { handleMessageEchoes, type EchoDeps, type MessageEcho } from '@/lib/sdc/message-echoes';
import { applyPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync';
import { applyRealtimeInsert, previewAfterRealtimeInsert } from '@/lib/inbox/optimistic-messages';
import type { Message } from '@/types';

vi.mock('@/lib/whatsapp/message-status-sync', () => ({ applyPendingMessageStatuses: vi.fn(async () => []) }));

type Row = Record<string, unknown>;
const WABA = '102290129340398';
const PNID = '106540352242922';
const BUSINESS = '15550783881';
const CUSTOMER = '919800000001';

function fakeDb(opts: { missingOriginColumn?: boolean } = {}) {
  const tables: Record<string, Row[]> = {
    whatsapp_config: [{ id: 'cfg-1', account_id: 'acct-1', user_id: 'owner-1', waba_id: WABA, phone_number_id: PNID, access_token: 'enc' }],
    messages: [],
    conversations: [],
  };
  const updates: { table: string; patch: Row }[] = [];
  const rpcs: string[] = [];
  const db = {
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = [];
      let patch: Row | null = null;
      let upsertRow: Row | null = null;
      const q: Record<string, unknown> = {
        select: () => q,
        eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q; },
        or: (expr: string) => {
          // only the forms this module uses: last_message_at.is.null,last_message_at.lt."<iso>"
          const iso = /lt\."([^"]+)"/.exec(expr)?.[1] ?? '';
          filters.push((r) => r.last_message_at == null || String(r.last_message_at) < iso);
          return q;
        },
        update: (p: Row) => { patch = p; return q; },
        upsert: (row: Row, o: { onConflict: string; ignoreDuplicates: boolean }) => {
          expect(o).toEqual({ onConflict: 'conversation_id,message_id', ignoreDuplicates: true });
          upsertRow = row;
          return q;
        },
        then: (resolve: (r: { data: Row[] | null; error: { code: string } | null }) => unknown) => {
          if (upsertRow) {
            if (opts.missingOriginColumn) return resolve({ data: null, error: { code: 'PGRST204' } });
            const dup = tables.messages.some((m) => m.conversation_id === upsertRow!.conversation_id && m.message_id === upsertRow!.message_id);
            if (dup) return resolve({ data: [], error: null });
            const row = { id: `msg-${tables.messages.length + 1}`, ...upsertRow };
            tables.messages.push(row);
            return resolve({ data: [{ id: row.id }], error: null });
          }
          const matched = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
          if (patch) {
            updates.push({ table, patch });
            matched.forEach((r) => Object.assign(r, patch));
          }
          return resolve({ data: matched, error: null });
        },
      };
      return q;
    },
    rpc: (name: string) => { rpcs.push(name); return Promise.resolve({ data: null, error: null }); },
  } as unknown as SupabaseClient;
  return { db, tables, updates, rpcs };
}

function harness(opts: { missingOriginColumn?: boolean; signed?: boolean; env?: Record<string, string> } = {}) {
  const store = fakeDb(opts);
  const contacts: Row[] = [];
  const createdContacts: Row[] = [];
  const deps: EchoDeps = {
    db: store.db,
    isSignedByAccountApp: vi.fn(async () => opts.signed ?? true),
    findOrCreateContact: vi.fn(async (accountId, _owner, identity) => {
      let c = contacts.find((x) => x.account_id === accountId && (x.phone === identity.phone || (identity.waUserId && x.wa_user_id === identity.waUserId)));
      if (!c) {
        c = { id: `ct-${contacts.length + 1}`, account_id: accountId, phone: identity.phone, wa_user_id: identity.waUserId };
        contacts.push(c);
        createdContacts.push(c);
      }
      return { contact: { id: String(c.id) } };
    }),
    findOrCreateConversation: vi.fn(async (accountId, _owner, contactId) => {
      let conv = store.tables.conversations.find((x) => x.contact_id === contactId);
      if (!conv) {
        conv = { id: `cv-${store.tables.conversations.length + 1}`, account_id: accountId, contact_id: contactId, unread_count: 0, last_message_at: null, last_inbound_at: null };
        store.tables.conversations.push(conv);
      }
      return { conversation: { id: String(conv.id) } };
    }),
    env: opts.env ?? {},
  };
  return { deps, ...store, contacts, createdContacts };
}

const echo = (over: Partial<MessageEcho> = {}): MessageEcho => ({
  from: BUSINESS,
  to: CUSTOMER,
  to_user_id: 'IN.13491208655302741918',
  id: 'wamid.echo-1',
  timestamp: '1739321024',
  type: 'text',
  text: { body: 'Your appointment is confirmed.' },
  ...over,
});
const change = (echoes: MessageEcho[], over: { wabaId?: string; pnid?: string } = {}) => ({
  wabaId: over.wabaId ?? WABA,
  value: {
    metadata: { phone_number_id: over.pnid ?? PNID, display_phone_number: BUSINESS },
    contacts: [{ wa_id: CUSTOMER, user_id: 'IN.13491208655302741918', profile: { name: 'Test Customer' } }],
    message_echoes: echoes,
  },
});

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('recording an echo', () => {
  it('stores a text echo once, as an outgoing Business app message to the RECIPIENT, with its original time', async () => {
    const h = harness();
    expect(await handleMessageEchoes(h.deps, change([echo()]))).toEqual(['recorded']);
    expect(h.tables.messages).toHaveLength(1);
    expect(h.tables.messages[0]).toMatchObject({
      sender_type: 'agent',
      sender_id: null,
      sdc_origin: 'business_app',
      content_type: 'text',
      content_text: 'Your appointment is confirmed.',
      message_id: 'wamid.echo-1',
      status: 'sent',
      created_at: new Date(1739321024 * 1000).toISOString(),
    });
    // The customer is the recipient, never the business sender.
    expect(vi.mocked(h.deps.findOrCreateContact).mock.calls[0][2]).toMatchObject({ phone: CUSTOMER, waUserId: 'IN.13491208655302741918' });
    // An early status parked by the status webhook is applied now.
    expect(applyPendingMessageStatuses).toHaveBeenCalledWith(h.db, 'acct-1', 'wamid.echo-1');
  });

  it('SDC 6B.3A: a portal link pasted in the Business app is stored and previewed without its token', async () => {
    const h = harness();
    const token = 'Z'.repeat(43);
    await handleMessageEchoes(h.deps, change([echo({ text: { body: `Your link: https://app.example.invalid/portal/access#t=${token}` } })]));
    expect(h.tables.messages[0].content_text).toBe('Your link: https://app.example.invalid/portal/access#t=[secure-link]');
    expect(JSON.stringify(h.tables)).not.toContain(token);
    expect(JSON.stringify(h.updates)).not.toContain(token);
  });

  it('never sends, never counts as a customer message and never opens the 24-hour window', async () => {
    const h = harness();
    await handleMessageEchoes(h.deps, change([echo()]));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.rpcs).toEqual([]); // no bump_conversation_on_inbound (unread, reopen)
    const conv = h.tables.conversations[0];
    expect(conv).toMatchObject({ unread_count: 0, last_inbound_at: null });
    for (const u of h.updates) {
      expect(Object.keys(u.patch).sort()).toEqual(['last_message_at', 'last_message_text', 'updated_at']);
    }
  });

  it('a repeated or concurrent delivery records one message and touches the conversation once', async () => {
    const h = harness();
    const results = await Promise.all([handleMessageEchoes(h.deps, change([echo()])), handleMessageEchoes(h.deps, change([echo()]))]);
    expect(results.flat().sort()).toEqual(['duplicate', 'recorded']);
    expect(await handleMessageEchoes(h.deps, change([echo()]))).toEqual(['duplicate']);
    expect(h.tables.messages).toHaveLength(1);
    expect(h.updates.filter((u) => u.table === 'conversations')).toHaveLength(1);
  });

  it('uses the existing conversation, or opens one for a new customer', async () => {
    const h = harness();
    await handleMessageEchoes(h.deps, change([echo()]));
    await handleMessageEchoes(h.deps, change([echo({ id: 'wamid.echo-2', timestamp: '1739321100' })]));
    expect(h.tables.conversations).toHaveLength(1);
    expect(new Set(h.tables.messages.map((m) => m.conversation_id))).toEqual(new Set(['cv-1']));
    await handleMessageEchoes(h.deps, change([echo({ id: 'wamid.echo-3', to: '919800000002', to_user_id: 'IN.99999999999999' })]));
    expect(h.tables.conversations).toHaveLength(2);
  });

  it('a late, older echo is stored at its own time and does not replace a newer preview', async () => {
    const h = harness();
    await handleMessageEchoes(h.deps, change([echo({ id: 'wamid.new', timestamp: '1739321200', text: { body: 'newer' } })]));
    await handleMessageEchoes(h.deps, change([echo({ id: 'wamid.old', timestamp: '1739321000', text: { body: 'older' } })]));
    expect(h.tables.messages.map((m) => m.message_id)).toEqual(['wamid.new', 'wamid.old']);
    expect(h.tables.conversations[0]).toMatchObject({ last_message_text: 'newer', last_message_at: new Date(1739321200 * 1000).toISOString() });
  });
});

describe('refusals', () => {
  it('a WABA or phone number that does not match one configured account is ignored', async () => {
    for (const c of [change([echo()], { wabaId: '999' }), change([echo()], { pnid: '000' })]) {
      const h = harness();
      expect(await handleMessageEchoes(h.deps, c)).toEqual(['invalid']);
      expect(h.tables.messages).toHaveLength(0);
      expect(h.deps.findOrCreateContact).not.toHaveBeenCalled();
    }
  });

  it('an echo signed by another Meta app, or not from the business number, is ignored', async () => {
    const unsigned = harness({ signed: false });
    expect(await handleMessageEchoes(unsigned.deps, change([echo()]))).toEqual(['invalid']);
    const h = harness();
    expect(await handleMessageEchoes(h.deps, change([echo({ from: '15550000000' })]))).toEqual(['invalid']);
    expect(h.tables.messages).toHaveLength(0);
  });

  it('unsupported types (media, edit, revoke, reaction) are skipped without downloading anything', async () => {
    const h = harness();
    const unsupported: MessageEcho[] = [
      echo({ id: 'w1', type: 'image', text: undefined, ...({ image: { id: 'media-1' } } as object) }),
      echo({ id: 'w2', type: 'edit', text: undefined }),
      echo({ id: 'w3', type: 'revoke', text: undefined }),
      echo({ id: 'w4', type: 'reaction', text: undefined }),
    ];
    expect(await handleMessageEchoes(h.deps, change(unsupported))).toEqual(Array(4).fill('unsupported_type'));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.tables.messages).toHaveLength(0);
  });

  it('manual testing mode records echoes only to allowlisted test numbers and creates no other contact', async () => {
    const env = { KAREOPS_MANUAL_TESTING: 'on', KAREOPS_TEST_RECIPIENTS: `+${CUSTOMER}` };
    const h = harness({ env });
    const outcomes = await handleMessageEchoes(
      h.deps,
      change([echo(), echo({ id: 'wamid.x', to: '919811111111', to_user_id: 'IN.1111111111' }), echo({ id: 'wamid.bsuid', to: undefined })]),
    );
    expect(outcomes).toEqual(['recorded', 'not_test_recipient', 'not_test_recipient']);
    expect(h.createdContacts.map((c) => c.phone)).toEqual([CUSTOMER]);
  });

  it('without sdc_005 applied nothing is stored under a wrong origin', async () => {
    const h = harness({ missingOriginColumn: true });
    expect(await handleMessageEchoes(h.deps, change([echo()]))).toEqual(['schema_missing']);
    expect(h.updates).toHaveLength(0);
  });
});

describe('inbox Realtime', () => {
  const msg = (over: Partial<Message>): Message => ({
    id: 'm', conversation_id: 'cv-1', sender_type: 'agent', content_type: 'text', content_text: 'x', status: 'sent', created_at: '2026-01-01T10:00:00.000Z', ...over,
  }) as Message;

  it('a live echo is shown in time order and never mistaken for this tab’s pending send', () => {
    const pending = msg({ id: 'temp-1', content_text: 'same text', created_at: '2026-01-01T10:05:00.000Z', status: 'sending' });
    const later = msg({ id: 'm2', created_at: '2026-01-01T10:03:00.000Z' });
    const echoRow = msg({ id: 'm-echo', content_text: 'same text', created_at: '2026-01-01T10:01:00.000Z', sdc_origin: 'business_app' });
    const next = applyRealtimeInsert([msg({ id: 'm1' }), later, pending], echoRow);
    expect(next.map((m) => m.id)).toEqual(['m1', 'm-echo', 'm2', 'temp-1']);
  });

  it('an echo does not raise the unread count or move the preview backwards', () => {
    const conv = { last_message_text: 'newest', last_message_at: '2026-01-01T10:05:00.000Z', unread_count: 2 };
    expect(previewAfterRealtimeInsert(conv, msg({ created_at: '2026-01-01T10:01:00.000Z', sdc_origin: 'business_app' } as Partial<Message>), false)).toEqual(conv);
    expect(previewAfterRealtimeInsert(conv, msg({ sender_type: 'customer', content_text: 'hi', created_at: '2026-01-01T10:06:00.000Z' }), false)).toEqual({
      last_message_text: 'hi', last_message_at: '2026-01-01T10:06:00.000Z', unread_count: 3,
    });
  });
});
