import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  afterCallbacks: [] as Array<() => unknown>,
  resolveConversationByPhone: vi.fn(),
  sendMessageToConversation: vi.fn(),
  dispatchWebhookEvent: vi.fn(),
  assertExistingContactForSend: vi.fn(),
  assertPublicTemplateAllowed: vi.fn(),
  supabase: { __client: true },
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
    accountId: 'account-1',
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

describe('POST /api/v1/messages', () => {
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
