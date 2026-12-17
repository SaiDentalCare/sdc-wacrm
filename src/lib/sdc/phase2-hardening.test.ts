// KareOps Connect — Phase 2 hardening: dashboard idempotency, the client
// double-send guard, Hindi/Telugu keywords, explicit opt-in, branding and
// the policy cache. In-memory only: no network, no database.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_APP_NAME, brandMessages, resolveAppName } from './brand';
import { ConsentEvidenceError, normalizeKeyword, OPT_IN_KEYWORDS, OPT_OUT_KEYWORDS, parseConsentKeyword, setContactConsent } from './consent';
import { reserveDashboardSend, runDashboardReservedSend } from './dashboard-idempotency';
import { claimDashboardSend, postDashboardSend, SendUnconfirmedError } from './dashboard-send';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import { fakeDb } from './test-fake-db';

const ACCOUNT = 'acct-1';
const CONV = 'conv-1';
const USER_A = '00000000-0000-4000-8000-00000000000a';
const USER_B = '00000000-0000-4000-8000-00000000000b';
const BODY = { conversation_id: CONV, message_type: 'text', content_text: 'Your appointment is at 10:00' };

const req = (key?: string) =>
  new Request('http://local/api/whatsapp/send', {
    method: 'POST',
    headers: key ? { 'Idempotency-Key': key } : {},
  });

const ok = async () => ({ messageId: 'msg-1', whatsappMessageId: 'wamid.1' });

describe('dashboard send idempotency (server)', () => {
  it('without a key behaves as upstream and touches no store', async () => {
    const { db, tables } = fakeDb();
    const r = await reserveDashboardSend(req(), { accountId: ACCOUNT, userId: USER_A, conversationId: CONV, body: BODY }, db);
    expect(r.kind).toBe('none');
    expect(tables.sdc_send_reservations ?? []).toHaveLength(0);
  });

  it('rejects a malformed key without sending', async () => {
    const { db } = fakeDb();
    const r = await reserveDashboardSend(req('bad key!'), { accountId: ACCOUNT, userId: USER_A, conversationId: CONV, body: BODY }, db);
    expect(r.kind).toBe('response');
    if (r.kind === 'response') expect(r.response.status).toBe(400);
  });

  it('lets exactly one of two concurrent requests send, and replays the result', async () => {
    const { db } = fakeDb();
    const ctx = { accountId: ACCOUNT, userId: USER_A, conversationId: CONV, body: BODY };
    const [a, b] = await Promise.all([
      reserveDashboardSend(req('click-0001'), ctx, db),
      reserveDashboardSend(req('click-0001'), ctx, db),
    ]);
    const claimed = [a, b].filter((r) => r.kind === 'claimed');
    const refused = [a, b].filter((r) => r.kind === 'response');
    expect(claimed).toHaveLength(1);
    expect(refused).toHaveLength(1);
    if (refused[0].kind === 'response') {
      expect(refused[0].response.status).toBe(409);
      expect((await refused[0].response.json()).code).toBe('idempotency_in_progress');
    }

    const send = vi.fn(ok);
    if (claimed[0].kind !== 'claimed') throw new Error('unreachable');
    expect(claimed[0].clientReference).toBe(`ui:${USER_A}:click-0001`);
    const first = await runDashboardReservedSend(claimed[0].reservation, CONV, send, db);
    expect(first.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);

    const retry = await reserveDashboardSend(req('click-0001'), ctx, db);
    expect(retry.kind).toBe('response');
    if (retry.kind === 'response') {
      expect(retry.response.status).toBe(200);
      expect(retry.response.headers.get('Idempotent-Replayed')).toBe('true');
      expect(await retry.response.json()).toMatchObject({ success: true, replayed: true, message_id: 'msg-1' });
    }
  });

  it('scopes keys per user, so one agent never replays or blocks another', async () => {
    const { db } = fakeDb();
    const a = await reserveDashboardSend(req('same-key-01'), { accountId: ACCOUNT, userId: USER_A, conversationId: CONV, body: BODY }, db);
    const b = await reserveDashboardSend(req('same-key-01'), { accountId: ACCOUNT, userId: USER_B, conversationId: CONV, body: BODY }, db);
    expect(a.kind).toBe('claimed');
    expect(b.kind).toBe('claimed');
  });

  it('refuses the same key with different content (422)', async () => {
    const { db } = fakeDb();
    const ctx = { accountId: ACCOUNT, userId: USER_A, conversationId: CONV, body: BODY };
    await reserveDashboardSend(req('click-0002'), ctx, db);
    const r = await reserveDashboardSend(req('click-0002'), { ...ctx, body: { ...BODY, content_text: 'other' } }, db);
    if (r.kind !== 'response') throw new Error('expected a response');
    expect(r.response.status).toBe(422);
  });

  it('marks an ambiguous outcome unknown and never sends it again', async () => {
    const { db } = fakeDb();
    const ctx = { accountId: ACCOUNT, userId: USER_A, conversationId: CONV, body: BODY };
    const r = await reserveDashboardSend(req('click-0003'), ctx, db);
    if (r.kind !== 'claimed') throw new Error('expected a claim');
    const timeout = vi.fn(async () => {
      throw new SendMessageError('meta_error', 'timeout', 502, { cause: new MetaApiError('t', { httpStatus: 504 }) });
    });
    const res = await runDashboardReservedSend(r.reservation, CONV, timeout, db);
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('outcome_unknown');

    const again = await reserveDashboardSend(req('click-0003'), ctx, db);
    if (again.kind !== 'response') throw new Error('expected a response');
    expect(again.response.status).toBe(409);
    expect((await again.response.json()).code).toBe('outcome_unknown');
  });

  it('records a policy refusal as failed so the same action can be retried after it is fixed', async () => {
    const { db } = fakeDb();
    const ctx = { accountId: ACCOUNT, userId: USER_A, conversationId: CONV, body: BODY };
    const r = await reserveDashboardSend(req('click-0004'), ctx, db);
    if (r.kind !== 'claimed') throw new Error('expected a claim');
    const refused = await runDashboardReservedSend(
      r.reservation,
      CONV,
      async () => {
        throw new SendMessageError('contact_opted_out', 'opted out', 403);
      },
      db,
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'contact_opted_out' });
    const retry = await reserveDashboardSend(req('click-0004'), ctx, db);
    expect(retry.kind).toBe('claimed');
  });

  it('fails closed when the reservation store is unavailable', async () => {
    const broken = { from: () => ({ insert: () => ({ select: () => ({ maybeSingle: async () => ({ data: null, error: { code: '08006' } }) }) }) }) };
    const r = await reserveDashboardSend(
      req('click-0005'),
      { accountId: ACCOUNT, userId: USER_A, conversationId: CONV, body: BODY },
      broken as never,
    );
    if (r.kind !== 'response') throw new Error('expected a response');
    expect(r.response.status).toBe(503);
  });
});

describe('dashboard send guard and retries (client)', () => {
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

  it('drops an identical send while one is in flight (double click)', () => {
    const first = claimDashboardSend(BODY);
    expect(first).not.toBeNull();
    expect(claimDashboardSend({ ...BODY })).toBeNull();
    expect(claimDashboardSend({ ...BODY, content_text: 'different' })).not.toBeNull();
  });

  it('still drops an identical send just after a fast success, then allows it', () => {
    let t = 1_000;
    const now = () => t;
    const ticket = claimDashboardSend(BODY, now);
    ticket?.release();
    t += 200;
    expect(claimDashboardSend(BODY, now)).toBeNull();
    t += 2_000;
    expect(claimDashboardSend(BODY, now)).not.toBeNull();
  });

  it('reuses one key across network retries', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(json(200, { success: true }));
    const res = await postDashboardSend(BODY, { fetchImpl, sleep: async () => undefined });
    expect(res.status).toBe(200);
    const keys = fetchImpl.mock.calls.map(([, init]) => (init as RequestInit & { headers: Record<string, string> }).headers['Idempotency-Key']);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
  });

  it('waits out idempotency_in_progress with the same key', async () => {
    const sleep = vi.fn(async () => undefined);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json(409, { code: 'idempotency_in_progress', error: 'busy' }, { 'Retry-After': '2' }))
      .mockResolvedValueOnce(json(200, { success: true, replayed: true }));
    const res = await postDashboardSend(BODY, { fetchImpl, sleep, key: 'fixed-key-01' });
    expect(res.status).toBe(200);
    expect(sleep).toHaveBeenCalledWith(2_000);
  });

  it('never retries a definite or unknown answer', async () => {
    for (const [status, code] of [
      [502, 'outcome_unknown'],
      [409, 'outcome_unknown'],
      [403, 'contact_opted_out'],
    ] as const) {
      const fetchImpl = vi.fn().mockResolvedValue(json(status, { code, error: code }));
      const res = await postDashboardSend(BODY, { fetchImpl, sleep: async () => undefined });
      expect(res.status).toBe(status);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('reports a send it could not confirm as unconfirmed, not failed', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('offline'));
    await expect(postDashboardSend(BODY, { fetchImpl, sleep: async () => undefined })).rejects.toBeInstanceOf(SendUnconfirmedError);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

describe('Hindi and Telugu STOP/START', () => {
  const env = {};
  it('opts out on reviewed Hindi and Telugu words, in script and romanised', () => {
    for (const word of ['रोको', 'रोकें', 'बंद करो', 'मैसेज बंद करें', 'band karo', 'Roko', 'ఆపు', 'ఆపండి', 'ఆపేయండి', 'aapandi', 'Apandi']) {
      expect(parseConsentKeyword(word, env)?.status, word).toBe('opted_out');
    }
  });
  it('opts in on reviewed Hindi and Telugu words', () => {
    for (const word of ['शुरू करो', 'चालू करें', 'chalu karo', 'shuru karen', 'ప్రారంభించండి', 'మొదలుపెట్టండి', 'prarambhinchandi']) {
      expect(parseConsentKeyword(word, env)?.status, word).toBe('opted_in');
    }
  });
  it('keeps vowel signs (matras) and ignores danda, punctuation and zero-width joiners', () => {
    expect(normalizeKeyword('रोको।')).toBe('रोको');
    expect(parseConsentKeyword('ఆపండి!!', env)?.status).toBe('opted_out');
    expect(parseConsentKeyword('మెసేజ్లు ఆపండి', env)?.status).toBe('opted_out');
    expect(parseConsentKeyword('మెసేజ్‌లు ఆపండి', env)?.status).toBe('opted_out');
    // A different vowel sign is a different word: रोक ("stop" noun) ≠ रोको.
    expect(parseConsentKeyword('रोक', env)).toBeNull();
  });
  it('leaves out ambiguous words and never matches inside a sentence', () => {
    for (const text of ['बंद', 'band', 'बंद?', 'शुरू', 'shuru', 'कल का अपॉइंटमेंट बंद करो', 'please aapandi the reminder for tomorrow']) {
      expect(parseConsentKeyword(text, env), text).toBeNull();
    }
  });
  it('has no word in both lists', () => {
    const out = new Set(Object.values(OPT_OUT_KEYWORDS).flat().map(normalizeKeyword));
    for (const w of Object.values(OPT_IN_KEYWORDS).flat()) expect(out.has(normalizeKeyword(w)), w).toBe(false);
  });
});

describe('explicit opt-in', () => {
  const rpcDb = () => {
    const rpc = vi.fn(async () => ({ data: [{ status: 'opted_in', applied: true }], error: null }));
    return { db: { rpc } as never, rpc };
  };

  it('refuses an API opt-in without evidence before touching the database', async () => {
    const { db, rpc } = rpcDb();
    await expect(
      setContactConsent({ accountId: ACCOUNT, contactId: 'c-1', status: 'opted_in', source: 'api' }, db),
    ).rejects.toBeInstanceOf(ConsentEvidenceError);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('refuses a keyword opt-in without the inbound message id', async () => {
    const { db } = rpcDb();
    await expect(
      setContactConsent({ accountId: ACCOUNT, contactId: 'c-1', status: 'opted_in', source: 'inbound_keyword' }, db),
    ).rejects.toBeInstanceOf(ConsentEvidenceError);
  });

  it('records evidence and actor with an evidenced opt-in', async () => {
    const { db, rpc } = rpcDb();
    await setContactConsent(
      {
        accountId: ACCOUNT,
        contactId: 'c-1',
        status: 'opted_in',
        source: 'api',
        evidence: { method: 'written_form', reference: 'FORM-2026-0042', capturedBy: 'front-desk' },
        actor: 'api_key:k-1',
      },
      db,
    );
    expect(rpc).toHaveBeenCalledWith(
      'sdc_set_contact_consent',
      expect.objectContaining({
        p_evidence_method: 'written_form',
        p_evidence_reference: 'FORM-2026-0042',
        p_captured_by: 'front-desk',
        p_actor: 'api_key:k-1',
      }),
    );
  });

  it('maps the database refusal (22023) to an evidence error', async () => {
    const db = { rpc: vi.fn(async () => ({ data: null, error: { code: '22023' } })) } as never;
    await expect(
      setContactConsent(
        {
          accountId: ACCOUNT,
          contactId: 'c-1',
          status: 'opted_in',
          source: 'api',
          evidence: { method: 'written_form', reference: 'FORM-1', capturedBy: 'desk' },
        },
        db,
      ),
    ).rejects.toBeInstanceOf(ConsentEvidenceError);
  });

  it('never needs evidence to opt out', async () => {
    const { db, rpc } = rpcDb();
    await setContactConsent({ accountId: ACCOUNT, contactId: 'c-1', status: 'opted_out', source: 'api' }, db);
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});

describe('branding', () => {
  it('uses the default name unless a safe name is configured', () => {
    expect(resolveAppName(undefined)).toBe(DEFAULT_APP_NAME);
    expect(resolveAppName('  Sai Dental Connect ')).toBe('Sai Dental Connect');
    expect(resolveAppName('Bad {name}')).toBe(DEFAULT_APP_NAME);
    expect(resolveAppName("Clinic's inbox")).toBe(DEFAULT_APP_NAME);
  });
  it('rewrites every catalogue string and leaves the default untouched', () => {
    const catalogue = { Sidebar: { title: 'KareOps Connect' }, Invite: { msg: 'Join {a} on KareOps Connect: {url}' }, n: 1 };
    expect(brandMessages(catalogue, DEFAULT_APP_NAME)).toBe(catalogue);
    expect(brandMessages(catalogue, 'Sai Dental Connect')).toEqual({
      Sidebar: { title: 'Sai Dental Connect' },
      Invite: { msg: 'Join {a} on Sai Dental Connect: {url}' },
      n: 1,
    });
  });
  it('leaves no upstream product name in any shipped locale', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    for (const locale of ['en', 'es', 'pt', 'ko']) {
      const text = readFileSync(join(process.cwd(), 'messages', `${locale}.json`), 'utf8');
      expect(text, locale).not.toMatch(/wacrm|CRM Template|Plantilla de CRM|Modelo de CRM|CRM 템플릿/i);
    }
  });
});

describe('policy cache', () => {
  afterEach(() => vi.resetModules());

  it('does not cache a value read before an invalidation', async () => {
    const actual = await vi.importActual<typeof import('./policy')>('./policy');
    actual.invalidateKareOpsPolicy();
    let release: (v: unknown) => void = () => undefined;
    let reads = 0;
    const db = {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: () => {
              reads++;
              if (reads === 1) {
                return new Promise((r) => {
                  release = r;
                });
              }
              return Promise.resolve({ data: { marketing_enabled: true, outbound_media_enabled: null, external_ai_enabled: null }, error: null });
            },
          }),
        }),
      }),
    } as never;

    const stale = actual.getKareOpsPolicy('acct-cache', db);
    actual.invalidateKareOpsPolicy('acct-cache'); // an admin saved a change meanwhile
    release({ data: { marketing_enabled: false, outbound_media_enabled: null, external_ai_enabled: null }, error: null });
    expect((await stale).marketingEnabled).toBe(false);
    expect((await actual.getKareOpsPolicy('acct-cache', db)).marketingEnabled).toBe(true);
    expect(reads).toBe(2);
  });
});
