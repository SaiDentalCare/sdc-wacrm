import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  afterCallbacks: [] as Array<() => unknown>,
  resolveConversationByPhone: vi.fn(),
  sendMessageToConversation: vi.fn(),
  dispatchWebhookEvent: vi.fn(),
  assertExistingContactForSend: vi.fn(),
  assertPublicTemplateAllowed: vi.fn(),
  supabase: { __client: true },
  accountId: 'account-1',
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (callback: () => unknown) => {
    mocks.afterCallbacks.push(callback);
  },
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({
    supabase: mocks.supabase,
    accountId: mocks.accountId,
  })),
}));

vi.mock('@/lib/whatsapp/resolve-conversation', () => ({
  resolveConversationByPhone: mocks.resolveConversationByPhone,
}));

vi.mock('@/lib/whatsapp/send-message', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/send-message')>()),
  sendMessageToConversation: mocks.sendMessageToConversation,
}));

vi.mock('@/lib/sdc/public-send-guards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sdc/public-send-guards')>()),
  assertExistingContactForSend: mocks.assertExistingContactForSend,
  assertPublicTemplateAllowed: mocks.assertPublicTemplateAllowed,
}));

vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: mocks.dispatchWebhookEvent,
}));

import { POST } from './route';

function sendRequest() {
  return new Request('https://x.test/api/v1/messages', {
    method: 'POST',
    body: JSON.stringify({ to: '+14155550123', text: 'Hi', name: 'Jane' }),
  });
}

beforeEach(() => {
  mocks.afterCallbacks = [];
  mocks.accountId = 'account-1';
  mocks.resolveConversationByPhone.mockReset();
  mocks.sendMessageToConversation.mockReset();
  mocks.dispatchWebhookEvent.mockReset();
  mocks.assertExistingContactForSend.mockReset();
  mocks.assertPublicTemplateAllowed.mockReset();
  mocks.sendMessageToConversation.mockResolvedValue({
    messageId: 'm1',
    whatsappMessageId: 'wamid.1',
  });
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/v1/messages', () => {
  it('requires the approved hosted recipient, contact and idempotency key before resolving or reserving', async () => {
    mocks.accountId = '11111111-2222-4333-8444-555555555555';
    const hosted = {
      SDC_ENV: 'development', NODE_ENV: 'production', SDC_MESSAGING_ENABLED: 'true',
      SDC_WHATSAPP_ACCEPTANCE: 'meta_test_text', KAREOPS_TEST_NO_FUNDING_VERIFIED: 'true', KAREOPS_TEST_ACCOUNT_ID: mocks.accountId,
      KAREOPS_TEST_WABA_ID: '123', KAREOPS_TEST_PHONE_NUMBER_ID: '456', KAREOPS_TEST_RECIPIENTS: '+14155550123',
    };
    for (const [name, value] of Object.entries(hosted)) vi.stubEnv(name, value);
    const request = (to: string, key?: string) => new Request('https://x.test/api/v1/messages', {
      method: 'POST', headers: key ? { 'Idempotency-Key': key } : {},
      body: JSON.stringify({ to, text: 'Synthetic acceptance', contact_id: '11111111-2222-4333-8444-555555555555' }),
    });
    expect((await POST(request('+14155550123'))).status).toBe(400);
    expect((await POST(request('+14155550999', 'synthetic-key'))).status).toBe(403);
    vi.stubEnv('KAREOPS_TEST_RECIPIENTS', '');
    expect((await POST(request('+14155550123', 'synthetic-key'))).status).toBe(403);
    expect(mocks.assertExistingContactForSend).not.toHaveBeenCalled();
    expect(mocks.resolveConversationByPhone).not.toHaveBeenCalled();
    expect(mocks.sendMessageToConversation).not.toHaveBeenCalled();
  });
  it('SDC 9B.1: lifts free-only only for templates on the Meta test sender with the utility switch', async () => {
    mocks.accountId = '11111111-2222-4333-8444-555555555555';
    for (const [name, value] of Object.entries({
      SDC_ENV: 'development', NODE_ENV: 'production', SDC_MESSAGING_ENABLED: 'true',
      SDC_WHATSAPP_ACCEPTANCE: 'meta_test_text', KAREOPS_TEST_NO_FUNDING_VERIFIED: 'true', KAREOPS_TEST_ACCOUNT_ID: mocks.accountId,
      KAREOPS_TEST_WABA_ID: '123', KAREOPS_TEST_PHONE_NUMBER_ID: '456', KAREOPS_TEST_RECIPIENTS: '+14155550123',
    })) vi.stubEnv(name, value);
    const template = () => new Request('https://x.test/api/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ to: '+14155550123', type: 'template', template: { name: 'appointment_update', language: 'en_US', params: ['Asha'] }, contact_id: mocks.accountId }),
    });
    const off = await POST(template());
    expect([off.status, (await off.json()).error.code]).toEqual([403, 'paid_message_blocked']);
    vi.stubEnv('SDC_UTILITY_TEMPLATES', 'enabled');
    vi.stubEnv('SDC_UTILITY_TEMPLATE_ALLOWLIST', 'appointment_update:en_US');
    // Past the free-only gate; the hosted Idempotency-Key requirement is next.
    expect((await POST(template())).status).toBe(400);
    vi.stubEnv('SDC_WHATSAPP_ACCEPTANCE', 'live_business');
    expect((await POST(template())).status).toBe(403);
    expect(mocks.sendMessageToConversation).not.toHaveBeenCalled();
  });
  it('SDC 9D: accepts purpose "reminder" only as a hosted template behind its own switch and key format', async () => {
    mocks.accountId = '11111111-2222-4333-8444-555555555555';
    const reminder = (body: Record<string, unknown> = {}, key?: string) => new Request('https://x.test/api/v1/messages', {
      method: 'POST', headers: key ? { 'Idempotency-Key': key } : {},
      body: JSON.stringify({ to: '+14155550123', type: 'template', purpose: 'reminder', contact_id: mocks.accountId,
        template: { name: 'appointment_update', language: 'en_US', params: ['Asha'] }, ...body }),
    });
    const code = async (response: Response) => [response.status, (await response.json()).error.code];
    // Not hosted development: refused outright, whatever else is configured.
    expect(await code(await POST(reminder()))).toEqual([403, 'testing_message_not_allowed']);
    expect(await code(await POST(reminder({ purpose: 'campaign' })))).toEqual([400, 'bad_request']);
    for (const [name, value] of Object.entries({
      SDC_ENV: 'development', NODE_ENV: 'production', SDC_MESSAGING_ENABLED: 'true',
      SDC_WHATSAPP_ACCEPTANCE: 'meta_test_text', KAREOPS_TEST_NO_FUNDING_VERIFIED: 'true', KAREOPS_TEST_ACCOUNT_ID: mocks.accountId,
      KAREOPS_TEST_WABA_ID: '123', KAREOPS_TEST_PHONE_NUMBER_ID: '456', KAREOPS_TEST_RECIPIENTS: '+14155550123',
      SDC_UTILITY_TEMPLATES: 'enabled', SDC_UTILITY_TEMPLATE_ALLOWLIST: 'appointment_update:en_US',
    })) vi.stubEnv(name, value);
    expect(await code(await POST(reminder({ type: 'text', text: 'Hi' })))).toEqual([403, 'testing_message_not_allowed']);
    // The switch is off: the free-only gate stays closed for reminders even though manual templates pass it.
    expect(await code(await POST(reminder({}, 'sdcr:000000000000000000000001:000000000000000000000002')))).toEqual([403, 'paid_message_blocked']);
    vi.stubEnv('SDC_REMINDER_AUTOMATION', 'enabled');
    expect(await code(await POST(reminder({}, 'sdc:000000000000000000000001:000000000000000000000002')))).toEqual([400, 'bad_request']);
    expect(mocks.sendMessageToConversation).not.toHaveBeenCalled();
  });
  it('dispatches conversation.created when the API opens a new conversation', async () => {
    mocks.resolveConversationByPhone.mockResolvedValue({
      conversationId: 'cv1',
      contactId: 'c1',
      contactCreated: true,
      conversationCreated: true,
    });

    const res = await POST(sendRequest());
    expect(res.status).toBe(201);

    expect(mocks.afterCallbacks).toHaveLength(1);
    await mocks.afterCallbacks[0]();
    expect(mocks.dispatchWebhookEvent).toHaveBeenCalledWith(
      mocks.supabase,
      'account-1',
      'conversation.created',
      { conversation_id: 'cv1', contact_id: 'c1' }
    );
  });

  it('does not dispatch conversation.created for an existing conversation', async () => {
    mocks.resolveConversationByPhone.mockResolvedValue({
      conversationId: 'cv1',
      contactId: 'c1',
      contactCreated: false,
      conversationCreated: false,
    });

    const res = await POST(sendRequest());
    expect(res.status).toBe(201);
    expect(mocks.afterCallbacks).toHaveLength(0);
    expect(mocks.dispatchWebhookEvent).not.toHaveBeenCalled();
  });

  describe('contact_id (SDC Phase 4)', () => {
    const CONTACT = '11111111-2222-4333-8444-555555555555';
    const withContact = (contactId: unknown) =>
      new Request('https://x.test/api/v1/messages', {
        method: 'POST',
        body: JSON.stringify({ to: '+919000000001', text: 'Hi', contact_id: contactId }),
      });

    it('refuses before resolving when the contact does not match, so nothing is created', async () => {
      const { SendMessageError } = await import('@/lib/whatsapp/send-message');
      mocks.assertExistingContactForSend.mockRejectedValue(new SendMessageError('contact_mismatch', 'no', 409));
      const res = await POST(withContact(CONTACT));
      expect(res.status).toBe(409);
      expect((await res.json()).error.code).toBe('contact_mismatch');
      expect(mocks.resolveConversationByPhone).not.toHaveBeenCalled();
      expect(mocks.sendMessageToConversation).not.toHaveBeenCalled();
    });

    it('refuses without sending when resolution lands on another or a new contact', async () => {
      mocks.assertExistingContactForSend.mockResolvedValue(undefined);
      mocks.resolveConversationByPhone.mockResolvedValue({ conversationId: 'cv1', contactId: '22222222-2222-4333-8444-555555555555', contactCreated: false, conversationCreated: false });
      const res = await POST(withContact(CONTACT));
      expect(res.status).toBe(409);
      expect(mocks.sendMessageToConversation).not.toHaveBeenCalled();
    });

    it('sends to the matching existing contact', async () => {
      mocks.assertExistingContactForSend.mockResolvedValue(undefined);
      mocks.resolveConversationByPhone.mockResolvedValue({ conversationId: 'cv1', contactId: CONTACT, contactCreated: false, conversationCreated: false });
      const res = await POST(withContact(CONTACT.toUpperCase()));
      expect(res.status).toBe(201);
      expect(mocks.assertExistingContactForSend).toHaveBeenCalledWith(mocks.supabase, 'account-1', CONTACT, '+919000000001');
    });

    it('rejects a malformed contact_id as a bad request', async () => {
      const res = await POST(withContact('nope'));
      expect(res.status).toBe(400);
      expect(mocks.resolveConversationByPhone).not.toHaveBeenCalled();
    });
  });

  describe('template eligibility (SDC Phase 4A)', () => {
    const templateRequest = (headers: Record<string, string> = {}) =>
      new Request('https://x.test/api/v1/messages', {
        method: 'POST',
        headers,
        body: JSON.stringify({ to: '+919000000001', type: 'template', template: { name: 'promo', language: 'en', params: ['A'] } }),
      });

    it('refuses an ineligible template before any key is reserved, contact resolved or message sent', async () => {
      const { SendMessageError } = await import('@/lib/whatsapp/send-message');
      mocks.assertPublicTemplateAllowed.mockRejectedValue(new SendMessageError('template_not_allowed', 'no', 403));
      const res = await POST(templateRequest({ 'Idempotency-Key': 'sdc:test:0001' }));
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe('template_not_allowed');
      expect(mocks.assertPublicTemplateAllowed).toHaveBeenCalledWith(mocks.supabase, 'account-1', 'promo', 'en');
      expect(mocks.resolveConversationByPhone).not.toHaveBeenCalled();
      expect(mocks.sendMessageToConversation).not.toHaveBeenCalled();
    });

    it('does not check templates for text messages', async () => {
      mocks.resolveConversationByPhone.mockResolvedValue({ conversationId: 'cv1', contactId: 'c1', contactCreated: false, conversationCreated: false });
      const res = await POST(sendRequest());
      expect(res.status).toBe(201);
      expect(mocks.assertPublicTemplateAllowed).not.toHaveBeenCalled();
    });

    it('sends an eligible template', async () => {
      mocks.assertPublicTemplateAllowed.mockResolvedValue(undefined);
      mocks.resolveConversationByPhone.mockResolvedValue({ conversationId: 'cv1', contactId: 'c1', contactCreated: false, conversationCreated: false });
      const res = await POST(templateRequest());
      expect(res.status).toBe(201);
      expect(mocks.sendMessageToConversation).toHaveBeenCalledTimes(1);
    });
  });

  describe('free-only messaging (SDC Phase 6A)', () => {
    const body = (extra: Record<string, unknown>) =>
      new Request('https://x.test/api/v1/messages', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'sdc:test:0002' },
        body: JSON.stringify({ to: '+919000000001', ...extra }),
      });

    it('refuses every template and media send before anything is reserved, resolved or sent', async () => {
      vi.stubEnv('KAREOPS_PAID_MESSAGING', '');
      try {
        for (const [extra, code] of [
          [{ type: 'template', template: { name: 'appt_reminder', language: 'en', params: [] } }, 'paid_message_blocked'],
          [{ type: 'image', media_url: 'https://cdn.example/x.png' }, 'free_only_text_required'],
        ] as const) {
          const res = await POST(body(extra));
          expect(res.status).toBe(403);
          expect((await res.json()).error.code).toBe(code);
        }
        expect(mocks.assertPublicTemplateAllowed).not.toHaveBeenCalled();
        expect(mocks.resolveConversationByPhone).not.toHaveBeenCalled();
        expect(mocks.sendMessageToConversation).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('still sends text (the send core checks the 23-hour window)', async () => {
      vi.stubEnv('KAREOPS_PAID_MESSAGING', '');
      try {
        mocks.resolveConversationByPhone.mockResolvedValue({ conversationId: 'cv1', contactId: 'c1', contactCreated: false, conversationCreated: false });
        const res = await POST(sendRequest());
        expect(res.status).toBe(201);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
