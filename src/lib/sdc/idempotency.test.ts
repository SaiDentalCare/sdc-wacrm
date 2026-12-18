import { describe, expect, it } from 'vitest';

import { ApiError } from '@/lib/api/v1/respond';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import {
  beginSend,
  classifySendError,
  hashSendRequest,
  parseIdempotencyKey,
  reconcileReservation,
  releaseUnknown,
  runReservedSend,
  type SendReservation,
  type SentResult,
} from './idempotency';
import { KareOpsPolicyError } from './policy';
import { fakeDb } from './test-fake-db';

const ACCOUNT = 'acct-1';
const KEY = 'sdc-comm-0001';
const HASH = hashSendRequest({ to: '+919800000001', type: 'template', template: { name: 'appt' } });

const sent: SentResult = {
  message_id: 'msg-1',
  whatsapp_message_id: 'wamid.1',
  conversation_id: 'conv-1',
  contact_id: 'contact-1',
  contact_created: false,
};

const meta = (httpStatus: number) =>
  new SendMessageError('meta_error', 'Meta API error', 502, {
    cause: new MetaApiError('x', { httpStatus }),
  });

async function claim(db: ReturnType<typeof fakeDb>['db']): Promise<SendReservation> {
  const begun = await beginSend(db, ACCOUNT, KEY, HASH);
  if (begun.kind !== 'claimed') throw new Error('expected a claim');
  return begun.reservation;
}

describe('parseIdempotencyKey', () => {
  it('accepts absent and well-formed keys', () => {
    expect(parseIdempotencyKey(null)).toBeNull();
    expect(parseIdempotencyKey(' sdc:comm_01.A-b ')).toBe('sdc:comm_01.A-b');
  });
  it('rejects short or unsafe keys', () => {
    expect(() => parseIdempotencyKey('short')).toThrow(ApiError);
    expect(() => parseIdempotencyKey('has spaces in it')).toThrow(ApiError);
  });
});

describe('hashSendRequest', () => {
  it('ignores key order, phone formatting and the contact name', () => {
    expect(hashSendRequest({ to: '+91 98000 00001', type: 'template', template: { name: 'appt' }, name: 'A' })).toBe(HASH);
  });
  it('changes with the content', () => {
    expect(hashSendRequest({ to: '+919800000001', type: 'template', template: { name: 'other' } })).not.toBe(HASH);
  });
});

describe('classifySendError', () => {
  it('treats only a Meta 4xx as a definite rejection', () => {
    expect(classifySendError(meta(400)).outcome).toBe('failed');
    expect(classifySendError(meta(503)).outcome).toBe('unknown');
    expect(
      classifySendError(new SendMessageError('meta_error', 'x', 502, { cause: new TypeError('fetch failed') })).outcome,
    ).toBe('unknown');
  });
  it('knows a db_error after Meta accepted means sent', () => {
    const outcome = classifySendError(new SendMessageError('db_error', 'x', 500, { whatsappMessageId: 'wamid.9' }));
    expect(outcome).toMatchObject({ outcome: 'sent_unpersisted', whatsappMessageId: 'wamid.9' });
  });
  it('treats pre-send refusals as failed and anything unexpected as unknown', () => {
    expect(classifySendError(new KareOpsPolicyError('contact_opted_out', 'x')).outcome).toBe('failed');
    expect(classifySendError(new SendMessageError('bad_request', 'x', 400)).outcome).toBe('failed');
    expect(classifySendError(new Error('boom')).outcome).toBe('unknown');
  });
});

describe('beginSend', () => {
  it('lets exactly one of two concurrent requests send', async () => {
    const { db } = fakeDb();
    const results = await Promise.all([beginSend(db, ACCOUNT, KEY, HASH), beginSend(db, ACCOUNT, KEY, HASH)]);
    expect(results.filter((r) => r.kind === 'claimed')).toHaveLength(1);
    const replay = results.find((r) => r.kind === 'replay');
    expect(replay?.kind === 'replay' && replay.response.status).toBe(409);
  });

  it('refuses the same key with a different payload', async () => {
    const { db } = fakeDb();
    await claim(db);
    const other = await beginSend(db, ACCOUNT, KEY, 'different-hash');
    expect(other.kind === 'replay' && other.response.status).toBe(422);
  });

  it('turns an expired lease into unknown and never re-sends it', async () => {
    const { db, tables } = fakeDb();
    await claim(db);
    tables.sdc_send_reservations[0].lease_expires_at = new Date(Date.now() - 1000).toISOString();
    const again = await beginSend(db, ACCOUNT, KEY, HASH);
    expect(again.kind).toBe('replay');
    expect(tables.sdc_send_reservations[0].status).toBe('unknown');
    if (again.kind === 'replay') {
      expect(again.response.status).toBe(409);
      expect((await again.response.json()).error.code).toBe('outcome_unknown');
    }
  });

  it('allows a retry after a definite failure, once', async () => {
    const { db, tables } = fakeDb();
    const reservation = await claim(db);
    await runReservedSend(db, reservation, async () => {
      throw meta(400);
    });
    expect(tables.sdc_send_reservations[0].status).toBe('failed');
    const [a, b] = await Promise.all([beginSend(db, ACCOUNT, KEY, HASH), beginSend(db, ACCOUNT, KEY, HASH)]);
    expect([a.kind, b.kind].sort()).toEqual(['claimed', 'replay']);
    expect(tables.sdc_send_reservations[0].attempt_count).toBe(2);
  });
});

describe('runReservedSend', () => {
  it('stores a success and replays it without sending again', async () => {
    const { db } = fakeDb();
    const reservation = await claim(db);
    let sends = 0;
    const first = await runReservedSend(db, reservation, async () => {
      sends += 1;
      return sent;
    });
    expect(first.status).toBe(201);
    const replay = await beginSend(db, ACCOUNT, KEY, HASH);
    expect(replay.kind).toBe('replay');
    if (replay.kind === 'replay') {
      expect(replay.response.status).toBe(201);
      expect(replay.response.headers.get('Idempotent-Replayed')).toBe('true');
      expect((await replay.response.json()).data.whatsapp_message_id).toBe('wamid.1');
    }
    expect(sends).toBe(1);
  });

  it('records an ambiguous Meta failure as unknown and blocks blind retries', async () => {
    const { db, tables } = fakeDb();
    const reservation = await claim(db);
    const response = await runReservedSend(db, reservation, async (track) => {
      track({ conversationId: 'conv-1', contactId: 'contact-1' });
      throw meta(500);
    });
    expect(response.status).toBe(502);
    expect((await response.json()).error.code).toBe('outcome_unknown');
    expect(tables.sdc_send_reservations[0]).toMatchObject({ status: 'unknown', conversation_id: 'conv-1' });
    const retry = await beginSend(db, ACCOUNT, KEY, HASH);
    expect(retry.kind).toBe('replay');
  });

  // SDC Phase 4B: the dental dispatcher recorded only "refused" for a Meta 4xx.
  it('passes on WhatsApp\'s error identifiers for a Meta 4xx, without Meta\'s text', async () => {
    const { db, tables } = fakeDb();
    const reservation = await claim(db);
    const response = await runReservedSend(db, reservation, async () => {
      throw new SendMessageError('meta_error', 'Meta API error: (#131030) Recipient phone number not in allowed list', 502, {
        cause: new MetaApiError('(#131030) Recipient phone number not in allowed list', {
          httpStatus: 400, code: 131030, subcode: null, fbtraceId: 'AbC_12-x',
        }),
      });
    });
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body.error.code).toBe('meta_error');
    expect(body.error.meta).toEqual({ code: 131030, subcode: null, fbtrace_id: 'AbC_12-x' });
    expect(tables.sdc_send_reservations[0]).toMatchObject({ status: 'failed', error_code: 'meta_error', error_status: 502 });
    expect(tables.sdc_send_reservations[0].error_message).toContain('[meta_code=131030 meta_subcode=- fbtrace_id=AbC_12-x]');
  });

  it('drops a malformed Meta trace id', () => {
    const outcome = classifySendError(new SendMessageError('meta_error', 'x', 502, {
      cause: new MetaApiError('x', { httpStatus: 400, code: 100, fbtraceId: 'bad trace <id>' }),
    }));
    expect(outcome).toMatchObject({ outcome: 'failed', meta: { code: 100, subcode: null, fbtrace_id: null } });
  });

  it('marks Meta-accepted but unstored sends as sent', async () => {
    const { db, tables } = fakeDb();
    const reservation = await claim(db);
    await runReservedSend(db, reservation, async () => {
      throw new SendMessageError('db_error', 'x', 500, { whatsappMessageId: 'wamid.7' });
    });
    expect(tables.sdc_send_reservations[0]).toMatchObject({ status: 'sent', whatsapp_message_id: 'wamid.7' });
  });
});

describe('reconciliation and release', () => {
  it('resolves unknown to sent from the stored message, without sending', async () => {
    const { db, tables } = fakeDb({
      messages: [{ id: 'msg-5', conversation_id: 'conv-1', sdc_client_reference: KEY, message_id: 'wamid.5' }],
    });
    const reservation = await claim(db);
    await runReservedSend(db, reservation, async (track) => {
      track({ conversationId: 'conv-1' });
      throw new Error('socket hang up');
    });
    const row = tables.sdc_send_reservations[0] as unknown as SendReservation;
    const reconciled = await reconcileReservation(db, row);
    expect(reconciled).toMatchObject({ status: 'sent', whatsapp_message_id: 'wamid.5', message_id: 'msg-5' });
    expect(await releaseUnknown(db, reconciled, 'key-1')).toBeNull();
  });

  it('releases only an unknown outcome, and records who released it', async () => {
    const { db, tables } = fakeDb();
    const reservation = await claim(db);
    await runReservedSend(db, reservation, async () => {
      throw new Error('timeout');
    });
    const row = tables.sdc_send_reservations[0] as unknown as SendReservation;
    const released = await releaseUnknown(db, row, 'key-1');
    expect(released).toMatchObject({ status: 'failed', error_code: 'released_unconfirmed' });
    expect(tables.sdc_send_reservations[0].released_by_key_id).toBe('key-1');
    expect((await beginSend(db, ACCOUNT, KEY, HASH)).kind).toBe('claimed');
  });
});
