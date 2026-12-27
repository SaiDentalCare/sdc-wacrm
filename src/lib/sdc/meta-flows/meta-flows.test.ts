// KareOps Connect (SDC Phase 9F): Meta-native WhatsApp Flows — encryption, signatures, session tokens,
// replay, scope isolation, appointment exchange, completion, definition lifecycle and guarded delivery.
// Synthetic keys and fixtures only; Dental and the send core are faked; nothing reaches Meta.
import { createCipheriv, createDecipheriv, createHmac, generateKeyPairSync, publicEncrypt, randomBytes, constants, type KeyObject } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/whatsapp/send-message', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/send-message')>()),
  sendMessageToConversation: vi.fn(),
}));

import { sendMessageToConversation, SendMessageError } from '@/lib/whatsapp/send-message';
import { encrypt } from '@/lib/whatsapp/encryption';
import { verifySignatureHeader } from '@/lib/webhooks/sign';
import { SDC_DEFAULTS, SDC_UNIQUES, fakeSupabase, type Row } from '@/lib/sdc/test-support/fake-supabase';
import { FlowCryptoError, decryptFlowRequest, encryptFlowResponse, flipIv, flowPrivateKeys } from './crypto';
import { FLOW_TOKEN_TTL_MS, flowTokenHash, flowTokenSecret, flowTokenValid, issueFlowToken } from './tokens';
import { handleFlowEndpoint } from './endpoint';
import { handleFlowReply } from './reply';
import { createDraft, publishDefinition, publishRefusal, retireDefinition, syncDefinition } from './definitions';
import { sendFlowToConversation } from './send';
import { createDentalBooking, sessionReference } from './dental';
import { parseExchange, type DentalBooking, type DentalRequestResult } from './appointment';

const ACC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONTACT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_CONTACT = 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0';
const CONV = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const DEF = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SESSION = '12345678-1234-4234-8234-123456789012';
const DENTIST = '0123456789abcdef01234567';
const SECRET = 'synthetic-flow-token-secret-0123456789abcdef';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const ENV = {
  SDC_ENV: 'development', NODE_ENV: 'production', SDC_MESSAGING_ENABLED: 'true', SDC_WHATSAPP_ACCEPTANCE: 'simulation',
  KAREOPS_TEST_ACCOUNT_ID: ACC, KAREOPS_TEST_WABA_ID: '123', KAREOPS_TEST_PHONE_NUMBER_ID: '456', KAREOPS_TEST_RECIPIENTS: '+919800000001',
  SDC_META_FLOWS: 'enabled', SDC_META_FLOW_PRIVATE_KEY: PEM, SDC_META_FLOW_TOKEN_SECRET: SECRET,
  NEXT_PUBLIC_SITE_URL: 'https://dev-connect.saidentalcare.in', SDC_FLOW_DENTAL_ORIGIN: 'https://dev-api.saidentalcare.in',
};
const ENDPOINT_URI = 'https://dev-connect.saidentalcare.in/api/sdc/meta-flows/endpoint';
const send = vi.mocked(sendMessageToConversation);

function encryptRequest(payload: unknown, key: KeyObject = publicKey) {
  const aesKey = randomBytes(16);
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-128-gcm', aesKey, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  const encryptedKey = publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, aesKey);
  const body = JSON.stringify({ encrypted_flow_data: data.toString('base64'), encrypted_aes_key: encryptedKey.toString('base64'), initial_vector: iv.toString('base64') });
  return { body, aesKey, iv };
}

function decryptResponse(text: string, aesKey: Buffer, iv: Buffer) {
  const raw = Buffer.from(text, 'base64');
  const decipher = createDecipheriv('aes-128-gcm', aesKey, flipIv(iv));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString('utf8'));
}

const sign = (body: string) => `sha256=${createHmac('sha256', String(process.env.META_APP_SECRET)).update(body).digest('hex')}`;

function token(over: Partial<{ sessionId: string; accountId: string; contactId: string; expiresAt: Date }> = {}) {
  return issueFlowToken({ sessionId: SESSION, accountId: ACC, contactId: CONTACT, expiresAt: new Date(Date.now() + FLOW_TOKEN_TTL_MS), ...over }, SECRET);
}

function world(over: { session?: Row; definition?: Row } = {}) {
  const flowToken = token();
  const session = { id: SESSION, account_id: ACC, definition_id: DEF, contact_id: CONTACT, conversation_id: CONV, token_hash: flowTokenHash(flowToken),
    status: 'issued', screen: null, seq: 0, expires_at: new Date(Date.now() + FLOW_TOKEN_TTL_MS).toISOString(), request_key: 'uif:user:key-00000001', ...over.session };
  const fake = fakeSupabase({
    sdc_meta_flow_definitions: [{ id: DEF, account_id: ACC, flow_kind: 'appointment_request', version: 1, meta_flow_id: '987654321', status: 'published',
      cta: 'Request appointment', body_text: 'Tap to request a visit.', meta_status: 'PUBLISHED', ...over.definition }],
    sdc_meta_flow_sessions: [session], sdc_meta_flow_responses: [],
    contacts: [{ id: CONTACT, account_id: ACC, phone: '+91 98000 00001' }],
    conversations: [{ id: CONV, account_id: ACC, contact_id: CONTACT }],
    sdc_send_reservations: [],
  }, { uniques: SDC_UNIQUES, defaults: SDC_DEFAULTS });
  return { ...fake, flowToken, session: fake.tables.sdc_meta_flow_sessions[0] };
}

function fakeDental(result: DentalRequestResult = { status: 'pending' }) {
  const calls: string[] = [];
  const dental: DentalBooking = {
    async options() { calls.push('options'); return { clinic_name: 'Sai Dental Care', dates: ['2027-01-04', '2027-01-05'] }; },
    async slots(date) { calls.push(`slots:${date}`); return [{ dentist_id: DENTIST, dentist_name: 'Dr. Example', start_at: '2027-01-04T04:30:00Z' }]; },
    async request(input) { calls.push(`request:${input.dentist_id}:${input.start_at}`); return result; },
  };
  return { calls, dental: () => dental };
}
const SLOT = `${DENTIST}_${Date.parse('2027-01-04T04:30:00Z') / 1000}`;

async function exchange(fake: ReturnType<typeof world>, payload: Row, dental = fakeDental(), env: Record<string, string> = ENV) {
  const { body, aesKey, iv } = encryptRequest({ version: '3.0', flow_token: fake.flowToken, ...payload });
  const reply = await handleFlowEndpoint(fake.db, { rawBody: body, signature: sign(body), env, dental: dental.dental });
  return { reply, json: reply.contentType === 'text/plain' ? decryptResponse(reply.body, aesKey, iv) : JSON.parse(reply.body) };
}

beforeEach(() => {
  send.mockReset();
  send.mockResolvedValue({ messageId: 'msg-flow', whatsappMessageId: 'wamid.FLOW' } as never);
});

describe('encryption and keys', () => {
  it('decrypts a Meta request and encrypts the response with the flipped IV', () => {
    const { body, aesKey, iv } = encryptRequest({ action: 'ping', version: '3.0' });
    const request = decryptFlowRequest(JSON.parse(body), flowPrivateKeys(ENV));
    expect(request.payload).toEqual({ action: 'ping', version: '3.0' });
    expect(decryptResponse(encryptFlowResponse({ data: { status: 'active' } }, request.aesKey, request.iv), aesKey, iv)).toEqual({ data: { status: 'active' } });
    expect(flipIv(Buffer.from([0x00, 0xff, 0x0f])).toString('hex')).toBe('ff00f0');
  });

  it('refuses tampered data, a different key and malformed bodies; accepts the previous key during rotation', () => {
    const { body } = encryptRequest({ action: 'ping' });
    const tampered = JSON.parse(body);
    const data = Buffer.from(tampered.encrypted_flow_data, 'base64'); data[0] ^= 1;
    tampered.encrypted_flow_data = data.toString('base64');
    expect(() => decryptFlowRequest(tampered, flowPrivateKeys(ENV))).toThrow(FlowCryptoError);
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    expect(() => decryptFlowRequest(JSON.parse(encryptRequest({ action: 'ping' }, other.publicKey).body), flowPrivateKeys(ENV))).toThrow(FlowCryptoError);
    expect(() => decryptFlowRequest({ encrypted_flow_data: 'x' }, flowPrivateKeys(ENV))).toThrow(FlowCryptoError);
    const rotated = { ...ENV, SDC_META_FLOW_PRIVATE_KEY: other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), SDC_META_FLOW_PREVIOUS_PRIVATE_KEY: Buffer.from(PEM).toString('base64') };
    expect(flowPrivateKeys(rotated)).toHaveLength(2);
    expect(decryptFlowRequest(JSON.parse(body), flowPrivateKeys(rotated)).payload).toEqual({ action: 'ping' });
  });

  it('ignores keys shorter than 2048 bits and unparseable keys', () => {
    const weak = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(flowPrivateKeys({ SDC_META_FLOW_PRIVATE_KEY: weak })).toEqual([]);
    expect(flowPrivateKeys({ SDC_META_FLOW_PRIVATE_KEY: 'not a key' })).toEqual([]);
  });
});

describe('session tokens', () => {
  it('binds a token to its account, contact, session and expiry', () => {
    const now = new Date();
    const claims = { sessionId: SESSION, accountId: ACC, contactId: CONTACT };
    const t = token();
    expect(flowTokenValid(t, claims, SECRET, now)).toBe(true);
    expect(flowTokenValid(t, { ...claims, accountId: OTHER }, SECRET, now)).toBe(false);
    expect(flowTokenValid(t, { ...claims, contactId: OTHER_CONTACT }, SECRET, now)).toBe(false);
    expect(flowTokenValid(t, claims, `${SECRET}x`, now)).toBe(false);
    expect(flowTokenValid(t, claims, SECRET, new Date(Date.now() + FLOW_TOKEN_TTL_MS + 1000))).toBe(false);
    expect(flowTokenValid(`${t.slice(0, -1)}${t.endsWith('A') ? 'B' : 'A'}`, claims, SECRET, now)).toBe(false);
    expect(flowTokenSecret({ SDC_META_FLOW_TOKEN_SECRET: 'short' })).toBeNull();
  });
});

describe('data endpoint', () => {
  it('is off without the switch and enforces signature (432), decryption (421) and ping', async () => {
    const fake = world();
    const { body } = encryptRequest({ action: 'ping', version: '3.0' });
    expect((await handleFlowEndpoint(fake.db, { rawBody: body, signature: sign(body), env: { ...ENV, SDC_META_FLOWS: '' } })).status).toBe(404);
    expect((await handleFlowEndpoint(fake.db, { rawBody: body, signature: 'sha256=00', env: ENV })).status).toBe(432);
    expect((await handleFlowEndpoint(fake.db, { rawBody: '{"x":1}', signature: sign('{"x":1}'), env: ENV })).status).toBe(421);
    expect((await exchange(fake, { action: 'ping' })).json).toEqual({ data: { status: 'active' } });
  });

  it('walks APPOINTMENT → SLOT → DETAILS → SUCCESS and submits exactly one guest request', async () => {
    const fake = world();
    const dental = fakeDental();
    const init = await exchange(fake, { action: 'INIT' }, dental);
    expect(init.json).toMatchObject({ screen: 'APPOINTMENT', data: { clinic_name: 'Sai Dental Care', dates: [{ id: '2027-01-04' }, { id: '2027-01-05' }] } });
    const slot = await exchange(fake, { action: 'data_exchange', screen: 'APPOINTMENT', data: { date: '2027-01-04' } }, dental);
    expect(slot.json).toMatchObject({ screen: 'SLOT', data: { slots: [{ id: SLOT }] } });
    const details = await exchange(fake, { action: 'data_exchange', screen: 'SLOT', data: { date: '2027-01-04', slot: SLOT } }, dental);
    expect(details.json).toMatchObject({ screen: 'DETAILS', data: { slot: SLOT } });
    const submit = { action: 'data_exchange', screen: 'DETAILS', data: { date: '2027-01-04', slot: SLOT, full_name: 'Asha Rao', consent: true } };
    const done = await exchange(fake, submit, dental);
    expect(done.json).toEqual({ screen: 'SUCCESS', data: { extension_message_response: { params: { flow_token: fake.flowToken, request: 'appointment', status: 'pending' } } } });
    expect(fake.session).toMatchObject({ status: 'submitted', screen: 'SUCCESS' });
    // Meta retries the identical submit: answered again, no second Dental request.
    expect((await exchange(fake, submit, dental)).json.screen).toBe('SUCCESS');
    expect(dental.calls.filter(c => c.startsWith('request'))).toEqual([`request:${DENTIST}:2027-01-04T04:30:00Z`]);
    // Anything else after submission is closed.
    expect((await exchange(fake, { action: 'INIT' }, dental)).reply.status).toBe(427);
    expect(fake.tables.sdc_meta_flow_responses.every(r => !('data' in r) && /^[a-f0-9]{64}$/.test(String(r.request_digest)))).toBe(true);
  });

  it('re-offers times when Dental reports the slot was just taken (concurrent booking)', async () => {
    const fake = world();
    const dental = fakeDental({ error: 'slot_unavailable' });
    const result = await exchange(fake, { action: 'data_exchange', screen: 'DETAILS', data: { date: '2027-01-04', slot: SLOT, full_name: 'Asha Rao', consent: true } }, dental);
    expect(result.json).toMatchObject({ screen: 'SLOT', data: { error_message: expect.stringMatching(/just taken/) } });
    expect(fake.session.status).toBe('active');
  });

  it('refuses unknown fields and unsupported screens with an error screen, recording the refusal', async () => {
    const fake = world();
    const result = await exchange(fake, { action: 'data_exchange', screen: 'DETAILS', data: { date: '2027-01-04', slot: SLOT, full_name: 'Asha', consent: true, patient_id: 'p1' } });
    expect(result.json).toMatchObject({ screen: 'APPOINTMENT', data: { error_message: expect.any(String) } });
    expect(fake.tables.sdc_meta_flow_responses.at(-1)).toMatchObject({ outcome: 'refused', code: 'invalid_exchange' });
    expect(parseExchange('data_exchange', 'DETAILS', { date: '2027-01-04', slot: SLOT, full_name: 'call 9800000001', consent: true })).toBeNull();
    expect(parseExchange('data_exchange', 'DETAILS', { date: '2027-01-04', slot: SLOT, full_name: 'Asha', consent: false })).toBeNull();
  });

  it('answers 427 for expired, unknown, ended, out-of-scope and other-account sessions', async () => {
    expect((await exchange(world({ session: { expires_at: new Date(Date.now() - 1000).toISOString() } }), { action: 'INIT' })).reply.status).toBe(427);
    expect((await exchange(world({ session: { token_hash: 'f'.repeat(64) } }), { action: 'INIT' })).reply.status).toBe(427);
    expect((await exchange(world({ session: { status: 'cancelled' } }), { action: 'INIT' })).reply.status).toBe(427);
    expect((await exchange(world({ definition: { status: 'retired' } }), { action: 'INIT' })).reply.status).toBe(427);
    // A session of an account outside the acceptance scope (its token is otherwise valid).
    const other = world({ session: { account_id: OTHER } });
    other.flowToken = token({ accountId: OTHER });
    other.session.token_hash = flowTokenHash(other.flowToken);
    other.tables.sdc_meta_flow_definitions[0].account_id = OTHER;
    expect((await exchange(other, { action: 'INIT' })).reply.status).toBe(427);
  });

  it('acknowledges error notifications', async () => {
    const fake = world();
    expect((await exchange(fake, { action: 'data_exchange', screen: 'SLOT', data: { error: 'invalid_screen', error_message: 'x' } })).json).toEqual({ data: { acknowledged: true } });
    expect(fake.tables.sdc_meta_flow_responses[0]).toMatchObject({ kind: 'error_notification', outcome: 'acknowledged' });
  });
});

describe('completion (nfm_reply)', () => {
  const reply = (fake: ReturnType<typeof world>, over: Partial<{ accountId: string; contactId: string; whatsappMessageId: string }> = {}, env: Record<string, string> = ENV) =>
    handleFlowReply(fake.db, { accountId: ACC, contactId: CONTACT, whatsappMessageId: 'wamid.NFM', responseJson: JSON.stringify({ flow_token: fake.flowToken }), env, ...over });

  it('completes a submitted session once and refuses other contacts and accounts', async () => {
    const fake = world({ session: { status: 'submitted' } });
    expect(await reply(fake, { contactId: OTHER_CONTACT })).toBe('refused');
    expect(await reply(fake, { accountId: OTHER })).toBe('refused');
    expect(await reply(fake)).toBe('completed');
    expect(await reply(fake, { whatsappMessageId: 'wamid.NFM2' })).toBe('duplicate');
    expect(fake.session.status).toBe('completed');
  });

  it('ends a session that closed without a request, and is off without the switch', async () => {
    const fake = world();
    expect(await reply(fake, {}, { ...ENV, SDC_META_FLOWS: '' })).toBe('flows_off');
    expect(await reply(fake)).toBe('not_submitted');
    expect(fake.session).toMatchObject({ status: 'completed', failure_code: 'not_submitted' });
    expect(await handleFlowReply(fake.db, { accountId: ACC, contactId: CONTACT, whatsappMessageId: 'w', responseJson: '{bad', env: ENV })).toBe('invalid');
    expect(await reply(world({ session: { status: 'failed' } }))).toBe('refused');
  });
});

describe('definition lifecycle', () => {
  const draft = { id: DEF, status: 'draft', meta_synced_at: new Date().toISOString(), meta_status: 'PUBLISHED', meta_validation_errors: 0, meta_endpoint_uri: ENDPOINT_URI };

  it('publishes only a fresh, error-free PUBLISHED Flow on this deployment’s endpoint', () => {
    expect(publishRefusal(draft, ENV)).toBeNull();
    expect(publishRefusal({ ...draft, status: 'published' }, ENV)).toMatch(/draft/);
    expect(publishRefusal({ ...draft, meta_synced_at: new Date(Date.now() - 25 * 3_600_000).toISOString() }, ENV)).toMatch(/Sync/);
    expect(publishRefusal({ ...draft, meta_status: 'DRAFT' }, ENV)).toMatch(/PUBLISHED/);
    expect(publishRefusal({ ...draft, meta_validation_errors: 2 }, ENV)).toMatch(/validation/);
    expect(publishRefusal({ ...draft, meta_endpoint_uri: 'https://evil.example/endpoint' }, ENV)).toMatch(/endpoint/);
  });

  it('validates drafts, syncs read-only in simulation, publishes, and retires the previous version with its sessions', async () => {
    const fake = world();
    await expect(createDraft(fake.db, ACC, 'user', { flow_kind: 'appointment_request', meta_flow_id: '111', cta: 'Book 😀', body_text: 'x' })).rejects.toThrow(/emoji/);
    await expect(createDraft(fake.db, ACC, 'user', { flow_kind: 'appointment_request', meta_flow_id: '111', cta: 'Book', body_text: 'see https://x.test' })).rejects.toThrow(/links/);
    await expect(createDraft(fake.db, ACC, 'user', { flow_kind: 'clinical_history', meta_flow_id: '111', cta: 'Book', body_text: 'x' })).rejects.toThrow(/kind/);
    const created = await createDraft(fake.db, ACC, 'user', { flow_kind: 'appointment_request', meta_flow_id: '111', cta: 'Book a visit', body_text: 'Tap below.' });
    expect(created).toMatchObject({ status: 'draft', version: 2 });
    const fetcher = vi.fn();
    const synced = await syncDefinition(fake.db, ACC, String(created.id), { env: ENV, fetcher: fetcher as unknown as typeof fetch });
    expect(fetcher).not.toHaveBeenCalled();
    expect(synced).toMatchObject({ meta_status: 'PUBLISHED', meta_validation_errors: 0, meta_endpoint_uri: ENDPOINT_URI });
    await expect(publishDefinition(fake.db, OTHER, String(created.id), { env: ENV })).rejects.toThrow(/not found/);
    await publishDefinition(fake.db, ACC, String(created.id), { env: ENV });
    expect(fake.tables.sdc_meta_flow_definitions.map(d => d.status)).toEqual(['retired', 'published']);
    expect(fake.session).toMatchObject({ status: 'cancelled', failure_code: 'definition_retired' });
    await retireDefinition(fake.db, ACC, String(created.id));
    expect(fake.tables.sdc_meta_flow_definitions.map(d => d.status)).toEqual(['retired', 'retired']);
  });
});

describe('guarded delivery', () => {
  const args = (over: Partial<Parameters<typeof sendFlowToConversation>[1]> = {}) =>
    ({ accountId: ACC, conversationId: CONV, flowKind: 'appointment_request' as const, requestKey: 'uif:user:key-00000002', env: ENV, ...over });

  it('sends through the shared send core with a scoped session token, once per key', async () => {
    const fake = world();
    const first = await sendFlowToConversation(fake.db, args());
    expect(first).toMatchObject({ kind: 'sent', replayed: false });
    expect(send).toHaveBeenCalledTimes(1);
    const params = send.mock.calls[0][2] as { hostedSource: string; messageType: string; flowMessage: { flowId: string; flowToken: string; cta: string } };
    expect(params).toMatchObject({ hostedSource: 'flow', messageType: 'interactive', flowMessage: { flowId: '987654321', cta: 'Request appointment' } });
    const created = fake.tables.sdc_meta_flow_sessions.find(s => s.request_key === 'uif:user:key-00000002')!;
    expect(created.token_hash).toBe(flowTokenHash(params.flowMessage.flowToken));
    expect(JSON.stringify(created)).not.toContain(params.flowMessage.flowToken);
    expect(await sendFlowToConversation(fake.db, args())).toMatchObject({ kind: 'sent', replayed: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('refuses when off, unpublished, unconfigured or out of scope, and records definite failures', async () => {
    expect(await sendFlowToConversation(world().db, args({ env: { ...ENV, SDC_META_FLOWS: '' } }))).toMatchObject({ kind: 'failed', code: 'meta_flows_off' });
    expect(await sendFlowToConversation(world().db, args({ env: { ...ENV, SDC_META_FLOW_TOKEN_SECRET: '' } }))).toMatchObject({ kind: 'failed', code: 'flow_token_unconfigured' });
    expect(await sendFlowToConversation(world({ definition: { status: 'draft' } }).db, args())).toMatchObject({ kind: 'failed', code: 'flow_not_published' });
    expect(await sendFlowToConversation(world().db, args({ conversationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }))).toMatchObject({ kind: 'failed', code: 'not_found' });
    send.mockRejectedValueOnce(new SendMessageError('consent_required', 'No WhatsApp opt-in is recorded.', 403));
    const fake = world();
    expect(await sendFlowToConversation(fake.db, args())).toMatchObject({ kind: 'failed', code: 'consent_required' });
    expect(fake.tables.sdc_meta_flow_sessions.find(s => s.request_key === 'uif:user:key-00000002')).toMatchObject({ status: 'failed', failure_code: 'consent_required' });
    send.mockRejectedValueOnce(new Error('socket hang up'));
    expect(await sendFlowToConversation(world().db, args())).toEqual({ kind: 'unknown' });
  });
});

describe('Dental booking bridge', () => {
  it('signs with the account’s Dental endpoint secret, posts only to the configured origin, never follows redirects', async () => {
    const fake = fakeSupabase({ webhook_endpoints: [
      { account_id: ACC, is_active: true, events: ['sdc.contact.inbound'], url: 'https://attacker.example/hook', secret: encrypt('wrong-secret') },
      { account_id: ACC, is_active: true, events: ['sdc.contact.inbound'], url: 'https://dev-api.saidentalcare.in/api/integrations/connect/webhook', secret: encrypt('dental-receiver-secret') },
    ] });
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ data: { status: 'pending' } }), { status: 201 }));
    const booking = createDentalBooking(fake.db, { accountId: ACC, sessionId: SESSION, contactId: CONTACT, mobile: '9800000001', env: ENV, fetcher: fetcher as unknown as typeof fetch });
    expect(await booking.request({ full_name: 'Asha Rao', dentist_id: DENTIST, start_at: '2027-01-04T04:30:00Z' })).toEqual({ status: 'pending' });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe('https://dev-api.saidentalcare.in/api/integrations/connect/webhooks/flow-booking');
    expect(init.redirect).toBe('error');
    expect(verifySignatureHeader(init.headers['x-wacrm-signature'], String(init.body), 'dental-receiver-secret', Math.floor(Date.now() / 1000))).toBe(true);
    expect(JSON.parse(String(init.body))).toMatchObject({ account_id: ACC, action: 'request', session_ref: sessionReference(SESSION), mobile: '9800000001', full_name: 'Asha Rao' });
    expect(Object.keys(JSON.parse(String(init.body))).sort()).toEqual(['account_id', 'action', 'consent', 'contact_id', 'dentist_id', 'full_name', 'mobile', 'request_id', 'sent_at', 'session_ref', 'start_at']);
  });

  it('fails closed without a configured endpoint, a verified mobile or a reachable Dental', async () => {
    const empty = createDentalBooking(fakeSupabase({ webhook_endpoints: [] }).db, { accountId: ACC, sessionId: SESSION, contactId: CONTACT, mobile: '9800000001', env: ENV, fetcher: vi.fn() as unknown as typeof fetch });
    expect(await empty.options()).toBeNull();
    const noMobile = createDentalBooking(fakeSupabase({}).db, { accountId: ACC, sessionId: SESSION, contactId: CONTACT, mobile: null, env: ENV });
    expect(await noMobile.request({ full_name: 'A B', dentist_id: DENTIST, start_at: '2027-01-04T04:30:00Z' })).toEqual({ error: 'invalid' });
    const down = createDentalBooking(fakeSupabase({ webhook_endpoints: [{ account_id: ACC, is_active: true, events: ['sdc.contact.inbound'], url: 'https://dev-api.saidentalcare.in/x', secret: encrypt('s') }] }).db,
      { accountId: ACC, sessionId: SESSION, contactId: CONTACT, mobile: '9800000001', env: ENV, fetcher: vi.fn(async () => { throw new Error('down'); }) as unknown as typeof fetch });
    expect(await down.slots('2027-01-04')).toBeNull();
  });
});
