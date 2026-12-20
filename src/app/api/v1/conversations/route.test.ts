import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  eqCalls: [] as [string, unknown][],
  orderCalls: [] as [string, unknown][],
  conversations: [] as { id: string }[],
  message: null as { created_at: string } | null,
  messageError: false,
  scopes: ['conversations:read', 'messages:read'],
}));

function fakeSupabase() {
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: (column: string, value: unknown) => {
      mocks.eqCalls.push([column, value]);
      return builder;
    },
    or: () => builder,
    order: (column: string, options: unknown) => {
      mocks.orderCalls.push([column, options]);
      return builder;
    },
    limit: () => builder,
    maybeSingle: async () => ({ data: mocks.message, error: mocks.messageError ? { code: 'read_error' } : null }),
    then: (resolve: (v: { data: unknown[]; error: null }) => void) =>
      resolve({ data: mocks.conversations, error: null }),
  };
  return { from: () => builder };
}

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({
    supabase: fakeSupabase(),
    accountId: 'account-1',
    scopes: mocks.scopes,
  })),
}));

import { GET } from './route';

describe('GET /api/v1/conversations', () => {
  it('rejects a non-UUID contact_id with 400 bad_request', async () => {
    const res = await GET(
      new Request('https://x.test/api/v1/conversations?contact_id=abc')
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('bad_request');
  });

  it('filters by a valid contact_id', async () => {
    const contactId = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';
    const res = await GET(
      new Request(
        `https://x.test/api/v1/conversations?contact_id=${contactId}`
      )
    );
    expect(res.status).toBe(200);
    expect(mocks.eqCalls).toContainEqual(['contact_id', contactId]);
  });

  it('reads the newest actual inbound in the canonical conversation, scoped by account and contact', async () => {
    mocks.eqCalls.length = 0;
    mocks.orderCalls.length = 0;
    mocks.conversations = [{ id: 'canonical-conversation' }, { id: 'newer-conversation' }];
    mocks.message = { created_at: '2026-12-20T01:30:00.000Z' };
    const contactId = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';
    const check = () => GET(new Request(`https://x.test/api/v1/conversations?view=service_window&contact_id=${contactId}`));
    const res = await check();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { contact_id: contactId, conversation_id: 'canonical-conversation', last_inbound_at: mocks.message.created_at } });
    expect(mocks.eqCalls).toEqual([
      ['account_id', 'account-1'], ['contact_id', contactId],
      ['conversation_id', 'canonical-conversation'], ['sender_type', 'customer'],
    ]);
    expect(mocks.orderCalls).toEqual([
      ['created_at', { ascending: true }], ['created_at', { ascending: false }],
    ]);
    mocks.messageError = true;
    expect((await check()).status).toBe(503);
    mocks.scopes = ['conversations:read'];
    expect((await check()).status).toBe(403);
  });
});
