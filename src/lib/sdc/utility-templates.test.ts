// SDC Phase 9B.1 — staff-confirmed utility templates on the unfunded Meta test sender.
// Mocked Meta (fetch) and an in-memory Supabase double only. Nothing reaches Meta.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { assertContactCanReceive } from '@/lib/sdc/consent';
import { KareOpsPolicyError } from '@/lib/sdc/policy';
import { classifySendError } from '@/lib/sdc/idempotency';
import { hostedSendContext, outboundAvailability } from '@/lib/sdc/testing-mode';
import { assertAllowlistedUtilityTemplate, assertTemplateContentHash, assertUtilityTemplateParams, portalButtonUrlAllowed, positionalVariableCount, templateContentHash, utilityTemplateDelivery } from '@/lib/sdc/utility-templates';
import { serializeTemplate } from '@/lib/sdc/public-send-guards';
import { sendTemplateMessage } from '@/lib/whatsapp/meta-api';
import { sendMessageToConversation, SendMessageError } from '@/lib/whatsapp/send-message';

const { templateRow } = vi.hoisted(() => ({ templateRow: { current: null as Record<string, unknown> | null } }));
vi.mock('@/lib/flows/admin-client', () => {
  const builder: Record<string, unknown> = {};
  for (const name of ['from', 'update', 'eq', 'in', 'select']) builder[name] = () => builder;
  builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: [], error: null });
  return { supabaseAdmin: () => builder };
});
vi.mock('@/lib/whatsapp/message-status-sync', () => ({ applyPendingMessageStatuses: vi.fn(async () => undefined) }));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v, encrypt: (v: string) => v, isLegacyFormat: () => false }));
vi.mock('@/lib/whatsapp/template-body', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/template-body')>()),
  resolveTemplateRow: vi.fn(async (_db: unknown, _account: string, name: string, language?: string | null) => (
    templateRow.current && templateRow.current.name === name
      ? { row: templateRow.current, language: language || 'en_US', malformed: false }
      : { row: null, language: language || 'en_US', malformed: false })),
}));

const account = '11111111-2222-4333-8444-555555555555';
const hosted = {
  SDC_ENV: 'development', NODE_ENV: 'production', SDC_MESSAGING_ENABLED: 'true',
  SDC_WHATSAPP_ACCEPTANCE: 'meta_test_text', KAREOPS_TEST_NO_FUNDING_VERIFIED: 'true', KAREOPS_TEST_ACCOUNT_ID: account,
  KAREOPS_TEST_WABA_ID: '123', KAREOPS_TEST_PHONE_NUMBER_ID: '456', KAREOPS_TEST_RECIPIENTS: '+919800000001',
  SDC_UTILITY_TEMPLATES: 'enabled', SDC_UTILITY_TEMPLATE_ALLOWLIST: 'appointment_update:en_US, bad entry, other:te:extra',
  KAREOPS_WELCOME_LINK_ORIGINS: 'https://app.example.invalid',
};
const ROW = {
  id: 'tpl-1', name: 'appointment_update', language: 'en_US', category: 'Utility', status: 'APPROVED',
  header_type: 'text', header_content: 'Sai Dental Care', body_text: 'Hello {{1}}, your appointment is on {{2}}.',
  footer_text: 'Reply STOP to opt out', buttons: [{ type: 'URL', text: 'Open portal', url: 'https://app.example.invalid/portal' }],
};
const META_TEMPLATE = {
  name: 'appointment_update', language: 'en_US', status: 'APPROVED', category: 'UTILITY',
  components: [
    { type: 'HEADER', format: 'TEXT', text: 'Sai Dental Care' },
    { type: 'BODY', text: 'Hello {{1}}, your appointment is on {{2}}.' },
    { type: 'FOOTER', text: 'Reply STOP to opt out' },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Open portal', url: 'https://app.example.invalid/portal' }] },
  ],
};
const SANDBOX = { id: '123', phone_numbers: { data: [{ id: '456', account_mode: 'SANDBOX' }] } };

const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => Response.json({ messages: [{ id: 'wamid.ok' }] }));
const posts = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/messages'));
const graph = (template: unknown = META_TEMPLATE, waba: unknown = SANDBOX) => {
  fetchMock.mockResolvedValueOnce(Response.json({ data: [template] }));
  fetchMock.mockResolvedValueOnce(Response.json(waba));
};

/** Records the window reads (newest customer message) so a template can prove it never needed one. */
function fakeDb() {
  const seen = { windowReads: 0, inserted: [] as Record<string, unknown>[] };
  const db = {
    from(table: string) {
      const builder: Record<string, unknown> = {};
      for (const name of ['select', 'in', 'order', 'limit', 'update']) builder[name] = () => builder;
      builder.eq = (column: string, value: unknown) => { if (table === 'messages' && column === 'sender_type' && value === 'customer') seen.windowReads++; return builder; };
      builder.insert = (row: Record<string, unknown>) => { seen.inserted.push(row); return builder; };
      builder.maybeSingle = async () => ({ data: null, error: null });
      builder.single = async () => ({
        data: table === 'conversations' ? { id: 'cv-1', contact: { id: 'ct-1', phone: '919800000001' } }
          : table === 'whatsapp_config' ? { id: 'cfg', waba_id: '123', phone_number_id: '456', access_token: 'synthetic' }
            : { id: 'msg-1' },
        error: null,
      });
      builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: [], error: null });
      return builder;
    },
  };
  return { db: db as unknown as SupabaseClient, seen };
}

const send = (db: SupabaseClient, overrides: Record<string, unknown> = {}) => sendMessageToConversation(db, account, {
  conversationId: 'cv-1', messageType: 'template', templateName: 'appointment_update', templateLanguage: 'en_US',
  templateParams: ['Asha', '20 Dec 10:30'], hostedSource: 'dental', clientReference: 'sdc:clinicA:000000000000000000000001',
  // Dental sends the content hash it confirmed (from GET /api/v1/templates).
  templateContentHash: templateRow.current ? templateContentHash(templateRow.current as never) : null,
  ...overrides,
});

beforeEach(() => {
  templateRow.current = { ...ROW };
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  for (const [name, value] of Object.entries(hosted)) vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('switch and stage', () => {
  it('is off by default and only on the hosted Meta test sender stage with an exact allowlist', () => {
    expect(utilityTemplateDelivery(hosted)).toMatchObject({ enabled: true });
    expect([...utilityTemplateDelivery(hosted).allowlist]).toEqual(['appointment_update:en_US']);
    for (const change of [
      { SDC_UTILITY_TEMPLATES: '' }, { SDC_UTILITY_TEMPLATES: 'true' }, { SDC_UTILITY_TEMPLATE_ALLOWLIST: 'bad' },
      { SDC_WHATSAPP_ACCEPTANCE: 'simulation' }, { SDC_WHATSAPP_ACCEPTANCE: 'live_business' }, { SDC_ENV: 'production' }, { NODE_ENV: 'development' },
    ]) expect(utilityTemplateDelivery({ ...hosted, ...change }).enabled).toBe(false);
    expect(outboundAvailability(account, hosted)).toMatchObject({ utilityTemplates: true, utilityTemplateAllowlist: ['appointment_update:en_US'] });
    expect(outboundAvailability(account, { ...hosted, KAREOPS_TEST_NO_FUNDING_VERIFIED: '' })).toMatchObject({ enabled: false, utilityTemplates: false });
    expect(outboundAvailability('other-account', hosted).utilityTemplates).toBe(false);
    expect(hostedSendContext(account, 'template', 'dental')).toMatchObject({ mode: 'meta_test_text' });
    expect(hostedSendContext(account, 'template', 'inbox')).toMatchObject({ mode: 'meta_test_text' });
    vi.stubEnv('SDC_UTILITY_TEMPLATES', '');
    expect(() => hostedSendContext(account, 'template', 'dental')).toThrow(/message type is disabled/);
  });

  it('accepts only exact, approved, allowlisted utility rows with positional variables and static parts', () => {
    expect(assertAllowlistedUtilityTemplate(ROW, 'en_US', hosted)).toBe(2);
    for (const [row, language] of [
      [ROW, 'en'], [{ ...ROW, category: 'Marketing' }, 'en_US'], [{ ...ROW, category: 'Authentication' }, 'en_US'],
      [{ ...ROW, status: 'PENDING' }, 'en_US'], [{ ...ROW, name: 'other_update' }, 'en_US'], [{ ...ROW, header_type: 'image' }, 'en_US'],
      [{ ...ROW, header_content: 'Hi {{1}}' }, 'en_US'], [{ ...ROW, body_text: 'Hi {{name}}' }, 'en_US'], [{ ...ROW, body_text: 'Hi {{2}}' }, 'en_US'],
      [{ ...ROW, buttons: [{ type: 'URL', url: 'https://x.invalid/{{1}}' }] }, 'en_US'], [{ ...ROW, buttons: [{ type: 'COPY_CODE' }] }, 'en_US'], [null, 'en_US'],
    ] as const) {
      expect(() => assertAllowlistedUtilityTemplate(row as never, language, hosted)).toThrow(KareOpsPolicyError);
    }
    expect(positionalVariableCount('{{1}} {{2}} {{1}}')).toBe(2);
  });
});

describe('send core and Meta chokepoint', () => {
  it('sends an approved utility template outside the service window after revalidating it with Meta', async () => {
    const { db, seen } = fakeDb();
    graph();
    await expect(send(db)).resolves.toEqual({ messageId: 'msg-1', whatsappMessageId: 'wamid.ok' });
    expect(seen.windowReads).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [lookup] = fetchMock.mock.calls[0];
    expect(String(lookup)).toMatch(/\/123\/message_templates\?name=appointment_update/);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ cache: 'no-store', redirect: 'error' });
    const body = JSON.parse(String(posts()[0][1]?.body));
    expect(body).toMatchObject({ type: 'template', to: '919800000001', template: { name: 'appointment_update', language: { code: 'en_US' } } });
    expect(body.template.components).toEqual([{ type: 'body', parameters: [{ type: 'text', text: 'Asha' }, { type: 'text', text: '20 Dec 10:30' }] }]);
    expect(seen.inserted[0]).toMatchObject({ content_type: 'template', content_text: 'Hello Asha, your appointment is on 20 Dec 10:30.', sdc_client_reference: 'sdc:clinicA:000000000000000000000001' });

    // Every send reads Meta again (no cached approval), and free-form text still needs the window.
    graph();
    await send(db);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    await expect(send(db, { messageType: 'text', contentText: 'Free text', templateName: null })).rejects.toMatchObject({ code: 'service_window_closed' });
    expect(posts()).toHaveLength(2);
  });

  it('refuses a recategorised, paused, changed or missing template at Meta before POST', async () => {
    for (const live of [
      { ...META_TEMPLATE, category: 'MARKETING' }, { ...META_TEMPLATE, status: 'PAUSED' }, { ...META_TEMPLATE, language: 'en' },
      { ...META_TEMPLATE, components: [{ type: 'BODY', text: 'Hello {{1}}, see {{2}} and {{3}}.' }] },
      { ...META_TEMPLATE, components: [{ type: 'HEADER', format: 'IMAGE' }, ...META_TEMPLATE.components.slice(1)] },
    ]) {
      fetchMock.mockResolvedValueOnce(Response.json({ data: [live] }));
      await expect(send(fakeDb().db)).rejects.toMatchObject({ code: 'template_changed', status: 403 });
    }
    fetchMock.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    await expect(send(fakeDb().db)).rejects.toMatchObject({ code: 'template_changed' });
    // A locally recategorised row is refused before any Meta request.
    templateRow.current = { ...ROW, category: 'Marketing' };
    const before = fetchMock.mock.calls.length;
    await expect(send(fakeDb().db)).rejects.toMatchObject({ code: 'template_not_allowed' });
    expect(fetchMock.mock.calls.length).toBe(before);
    expect(posts()).toHaveLength(0);
  });

  it('refuses invalid variables, consent withdrawal and non-test recipients before any Meta request', async () => {
    for (const templateParams of [['Asha'], ['Asha', '20 Dec', 'extra'], ['', '20 Dec'], ['Asha', 'see https://x.invalid'], ['Asha', 'x'.repeat(61)], ['Asha', 'two\nlines']]) {
      await expect(send(fakeDb().db, { templateParams })).rejects.toMatchObject({ code: 'template_params_invalid' });
    }
    await expect(send(fakeDb().db, { templateMessageParams: { body: ['Asha', '20 Dec'], buttonParams: { 0: 'x' } } })).rejects.toMatchObject({ code: 'template_params_invalid' });
    await expect(send(fakeDb().db, { templateLanguage: 'en' })).rejects.toMatchObject({ code: 'template_not_allowed' });
    vi.mocked(assertContactCanReceive).mockRejectedValueOnce(new KareOpsPolicyError('contact_opted_out', 'Opted out.'));
    await expect(send(fakeDb().db)).rejects.toMatchObject({ code: 'contact_opted_out' });
    vi.stubEnv('KAREOPS_TEST_RECIPIENTS', '+919800000002');
    await expect(send(fakeDb().db)).rejects.toMatchObject({ code: 'testing_recipient_not_allowed' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a funded or live sender after revalidation and before POST', async () => {
    graph(META_TEMPLATE, { ...SANDBOX, primary_funding_id: '789' });
    await expect(send(fakeDb().db)).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    graph(META_TEMPLATE, { id: '123', phone_numbers: { data: [{ id: '456', account_mode: 'LIVE' }] } });
    await expect(send(fakeDb().db)).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(posts()).toHaveLength(0);
  });

  it('never submits a template the revalidation did not approve for this request', async () => {
    const sender = hostedSendContext(account, 'template', 'dental')!;
    const args = { phoneNumberId: '456', accessToken: 'synthetic', to: '919800000001', accountId: account, templateName: 'appointment_update', language: 'en_US', params: ['Asha', '20 Dec'] };
    await expect(sendTemplateMessage({ ...args, hostedSender: sender })).rejects.toMatchObject({ code: 'template_not_allowed' });
    await expect(sendTemplateMessage({ ...args, hostedSender: { ...sender, verifiedTemplate: 'other:en_US' } })).rejects.toMatchObject({ code: 'template_not_allowed' });
    await expect(sendTemplateMessage({ ...args, hostedSender: { ...sender, mode: 'live_business', verifiedTemplate: 'appointment_update:en_US' } })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('turns an ambiguous Meta answer into an unknown outcome that is never retried automatically', async () => {
    graph();
    fetchMock.mockRejectedValueOnce(new Error('socket hang up'));
    const err = await send(fakeDb().db).catch((error) => error);
    expect(err).toBeInstanceOf(SendMessageError);
    expect(err.code).toBe('meta_error');
    expect(classifySendError(err)).toMatchObject({ outcome: 'unknown', code: 'outcome_unknown' });
    expect(posts()).toHaveLength(1);
  });
});

describe('buttons and content binding', () => {
  it('allows only quick replies, phone numbers and static portal URL buttons on an allowed origin', () => {
    expect(portalButtonUrlAllowed('https://app.example.invalid/portal', hosted)).toBe(true);
    expect(portalButtonUrlAllowed('https://app.example.invalid/portal/visits', hosted)).toBe(true);
    for (const url of ['https://evil.example/portal', 'http://app.example.invalid/portal', 'https://app.example.invalid/', 'https://app.example.invalid/portalx',
      'https://app.example.invalid/portal?t=abc', 'https://app.example.invalid/portal#t=abc', 'https://user:pw@app.example.invalid/portal', 'javascript:alert(1)', '']) {
      expect(portalButtonUrlAllowed(url, hosted)).toBe(false);
    }
    expect(portalButtonUrlAllowed('https://app.example.invalid/portal', { ...hosted, KAREOPS_WELCOME_LINK_ORIGINS: '' })).toBe(false);
    for (const buttons of [[{ type: 'URL', text: 'Open', url: 'https://evil.example/portal' }], [{ type: 'FLOW', text: 'Start' }], [{ type: 'OTP', text: 'Copy' }], [{ type: 'CATALOG', text: 'View' }]]) {
      expect(() => assertAllowlistedUtilityTemplate({ ...ROW, buttons } as never, 'en_US', hosted)).toThrow(KareOpsPolicyError);
    }
    expect(assertAllowlistedUtilityTemplate({ ...ROW, buttons: [{ type: 'QUICK_REPLY', text: 'OK' }, { type: 'PHONE_NUMBER', text: 'Call', phone_number: '+914012345678' }] } as never, 'en_US', hosted)).toBe(2);
  });

  it('refuses a Meta button this phase never sends and a changed phone number, before POST', async () => {
    const phoneRow = { ...ROW, buttons: [{ type: 'PHONE_NUMBER', text: 'Call', phone_number: '+914012345678' }] };
    templateRow.current = phoneRow;
    const withButtons = (buttons: unknown[]) => ({ ...META_TEMPLATE, components: [...META_TEMPLATE.components.slice(0, 3), { type: 'BUTTONS', buttons }] });
    fetchMock.mockResolvedValueOnce(Response.json({ data: [withButtons([{ type: 'PHONE_NUMBER', text: 'Call', phone_number: '+919999999999' }])] }));
    await expect(send(fakeDb().db)).rejects.toMatchObject({ code: 'template_changed' });
    // Sync drops FLOW and OTP buttons, so only Meta's definition shows them.
    fetchMock.mockResolvedValueOnce(Response.json({ data: [withButtons([...phoneRow.buttons, { type: 'FLOW', text: 'Start' }])] }));
    await expect(send(fakeDb().db)).rejects.toMatchObject({ code: 'template_not_allowed' });
    fetchMock.mockResolvedValueOnce(Response.json({ data: [withButtons([{ type: 'URL', text: 'Open', url: 'https://evil.example/portal' }])] }));
    await expect(send(fakeDb().db)).rejects.toMatchObject({ code: 'template_not_allowed' });
    expect(posts()).toHaveLength(0);
  });

  it('binds Dental to the confirmed synced content: a missing or stale hash is refused before any Meta request', async () => {
    const hash = templateContentHash(ROW as never);
    expect(serializeTemplate(ROW as never).content_hash).toBe(hash);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    for (const changed of [{ body_text: 'Hello {{1}}, your visit is on {{2}}.' }, { footer_text: 'Other footer' }, { header_content: 'Other header' },
      { buttons: [{ type: 'URL', text: 'Open portal', url: 'https://app.example.invalid/portal/visits' }] }, { category: 'Marketing' }, { language: 'en' }]) {
      expect(templateContentHash({ ...ROW, ...changed } as never)).not.toBe(hash);
    }
    for (const templateContentHashValue of [null, 'not-a-hash', templateContentHash({ ...ROW, footer_text: 'Older footer' } as never)]) {
      await expect(send(fakeDb().db, { templateContentHash: templateContentHashValue })).rejects.toMatchObject({ code: 'template_changed' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    // The inbox reads the row at send time; it is not required to send a hash.
    expect(() => assertTemplateContentHash(ROW as never, null, false)).not.toThrow();
    expect(() => assertTemplateContentHash(ROW as never, 'f'.repeat(64), false)).toThrow(KareOpsPolicyError);
  });
});

describe('values', () => {
  it('trims and accepts short single-line values only', () => {
    expect(assertUtilityTemplateParams(2, [' Asha ', '20 Dec'])).toEqual(['Asha', '20 Dec']);
    expect(() => assertUtilityTemplateParams(1, ['visit www.example.com'])).toThrow(/no links/);
    expect(() => assertUtilityTemplateParams(1, ['ok'], { headerText: 'Hi' })).toThrow(KareOpsPolicyError);
  });
});
