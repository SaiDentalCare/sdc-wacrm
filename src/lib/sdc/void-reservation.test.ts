// KareOps Connect (SDC Phase 6A): voiding an Idempotency-Key.
import { describe, expect, it } from 'vitest';

import { beginSend, hashSendRequest, voidReservation, VOID_REQUEST_HASH } from './idempotency';
import { fakeDb } from './test-fake-db';

const ACCOUNT = 'acct-1';
const KEY = 'sdc:aaaaaaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbbbbbb';
const HASH = hashSendRequest({ to: '+919800000001', type: 'text', text: 'Hello' });

const row = (extra: Record<string, unknown>) => ({
  id: 'r1', account_id: ACCOUNT, idempotency_key: KEY, request_hash: HASH, attempt_count: 1,
  lease_expires_at: null, conversation_id: null, contact_id: null, message_id: null, whatsapp_message_id: null,
  contact_created: null, error_code: null, error_status: null, error_message: null, released_at: null,
  created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...extra,
});

describe('voidReservation', () => {
  it('voids a key that was never reserved, so a late first request can never send', async () => {
    const { db, tables } = fakeDb();
    const result = await voidReservation(db, ACCOUNT, KEY, 'key-1');
    expect(result).toMatchObject({ kind: 'voided', created: true });
    expect(tables.sdc_send_reservations[0]).toMatchObject({ status: 'failed', request_hash: VOID_REQUEST_HASH, error_code: 'voided', released_by_key_id: 'key-1' });
    const late = await beginSend(db, ACCOUNT, KEY, HASH);
    expect(late.kind).toBe('replay');
    if (late.kind === 'replay') expect(late.response.status).toBe(422);
  });

  it('voids a failed reservation, which a same-body retry could otherwise re-claim', async () => {
    const { db, tables } = fakeDb({ sdc_send_reservations: [row({ status: 'failed', error_code: 'meta_error' })] });
    expect((await voidReservation(db, ACCOUNT, KEY, null)).kind).toBe('voided');
    const retry = await beginSend(db, ACCOUNT, KEY, HASH);
    expect(retry.kind).toBe('replay');
    expect(tables.sdc_send_reservations).toHaveLength(1);
    expect(tables.sdc_send_reservations[0].status).toBe('failed');
  });

  it('is idempotent', async () => {
    const { db } = fakeDb();
    await voidReservation(db, ACCOUNT, KEY, null);
    expect(await voidReservation(db, ACCOUNT, KEY, null)).toMatchObject({ kind: 'voided', created: false });
  });

  it('never voids a sent, in-flight or unknown outcome', async () => {
    const sent = fakeDb({ sdc_send_reservations: [row({ status: 'sent', whatsapp_message_id: 'wamid.1' })] });
    expect((await voidReservation(sent.db, ACCOUNT, KEY, null)).kind).toBe('already_sent');
    const sending = fakeDb({ sdc_send_reservations: [row({ status: 'sending', lease_expires_at: new Date(Date.now() + 60_000).toISOString() })] });
    expect((await voidReservation(sending.db, ACCOUNT, KEY, null)).kind).toBe('in_progress');
    expect(sending.tables.sdc_send_reservations[0].request_hash).toBe(HASH);
    const unknown = fakeDb({ sdc_send_reservations: [row({ status: 'unknown' })] });
    expect((await voidReservation(unknown.db, ACCOUNT, KEY, null)).kind).toBe('unknown');
    expect(unknown.tables.sdc_send_reservations[0].request_hash).toBe(HASH);
  });

  it('treats an expired sending lease as unknown, not voidable', async () => {
    const { db } = fakeDb({ sdc_send_reservations: [row({ status: 'sending', lease_expires_at: new Date(Date.now() - 1000).toISOString() })] });
    expect((await voidReservation(db, ACCOUNT, KEY, null)).kind).toBe('unknown');
  });
});
