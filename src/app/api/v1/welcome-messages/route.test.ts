// KareOps Connect (SDC Phase 6B.4): POST /api/v1/welcome-messages.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendMessageToConversation: vi.fn(),
  assertWelcomeAllowed: vi.fn(),
  beginSend: vi.fn(),
  settled: [] as Array<Record<string, unknown>>,
  supabase: { __client: true },
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({ supabase: mocks.supabase, accountId: 'account-1' })),
}));

vi.mock('@/lib/whatsapp/send-message', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/send-message')>()),
  sendMessageToConversation: mocks.sendMessageToConversation,
}));

vi.mock('@/lib/sdc/welcome', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sdc/welcome')>()),
  assertWelcomeAllowed: mocks.assertWelcomeAllowed,
}));

vi.mock('@/lib/sdc/idempotency', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sdc/idempotency')>();
  return {
    ...actual,
    beginSend: mocks.beginSend,
    // Runs `perform` with the real classification, recording the settlement.
    runReservedSend: async (_db: unknown, _r: unknown, perform: (t: (x: unknown) => void) => Promise<Record<string, unknown>>) => {
      const { fail, ok } = await import('@/lib/api/v1/respond');
      try {
        const result = await perform(() => undefined);
        mocks.settled.push({ status: 'sent' });
        return ok(result, 201);
      } catch (err) {
        const outcome = actual.classifySendError(err);
        mocks.settled.push({ status: outcome.outcome, code: outcome.code });
        if (outcome.outcome === 'unknown') return fail('outcome_unknown', actual.UNKNOWN_MESSAGE, 502);
        if (outcome.outcome === 'failed') return fail(outcome.code, outcome.message, outcome.status);
        return fail(outcome.code, outcome.message, 500);
      }
    },
  };
});

import { POST } from './route';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import { welcomeRefusal } from '@/lib/sdc/welcome';
import { KareOpsPolicyError } from '@/lib/sdc/policy';

const KEY = 'sdcw:aaaaaaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbbbbbb';
const BODY = {
  contact_id: '11111111-1111-4111-8111-111111111111',
  conversation_id: '22222222-2222-4222-8222-222222222222',
  trigger_message_id: 'wamid.HBgM=',
  text: 'Welcome to the clinic. Portal: https://app.saidentalcare.in/portal',
};

function req(body: Record<string, unknown> = BODY, key: string | null = KEY) {
  return new Request('https://x.test/api/v1/welcome-messages', {
    method: 'POST',
    headers: key ? { 'Idempotency-Key': key } : {},
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.stubEnv('KAREOPS_WELCOME_LINK_ORIGINS', 'https://app.saidentalcare.in');
  mocks.settled = [];
  mocks.sendMessageToConversation.mockReset().mockResolvedValue({ messageId: 'm1', whatsappMessageId: 'wamid.OUT' });
  mocks.assertWelcomeAllowed.mockReset().mockResolvedValue({ conversationId: BODY.conversation_id });
  mocks.beginSend.mockReset().mockResolvedValue({ kind: 'claimed', reservation: { id: 'r1' } });
});

describe('POST /api/v1/welcome-messages', () => {
  it('checks the welcome safeguards, then sends one free text into the existing conversation', async () => {
    const res = await POST(req());
    expect(res.status).toBe(201);
    expect(mocks.assertWelcomeAllowed).toHaveBeenCalledWith(mocks.supabase, {
      accountId: 'account-1',
      contactId: BODY.contact_id,
      conversationId: BODY.conversation_id,
      triggerMessageId: BODY.trigger_message_id,
      callerKey: KEY,
    });
    expect(mocks.sendMessageToConversation).toHaveBeenCalledTimes(1);
    expect(mocks.sendMessageToConversation.mock.calls[0][2]).toEqual({
      conversationId: BODY.conversation_id,
      messageType: 'text',
      contentText: BODY.text,
      clientReference: KEY,
    });
    expect((await res.json()).data).toMatchObject({ contact_created: false, whatsapp_message_id: 'wamid.OUT' });
  });

  it('needs an sdcw: Idempotency-Key, ids and text; refuses anything but text', async () => {
    expect((await POST(req(BODY, null))).status).toBe(400);
    expect((await POST(req(BODY, 'sdc:aaaaaaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbbbbbb'))).status).toBe(400);
    expect((await POST(req({ ...BODY, conversation_id: 'x' }))).status).toBe(400);
    expect((await POST(req({ ...BODY, text: '' }))).status).toBe(400);
    expect((await POST(req({ ...BODY, text: 'x'.repeat(1001) }))).status).toBe(400);
    for (const extra of [{ type: 'template' }, { media_url: 'https://x' }, { template: {} }, { to: '+911234567890' }]) {
      expect((await POST(req({ ...BODY, ...extra }))).status).toBe(400);
    }
    expect(mocks.beginSend).not.toHaveBeenCalled();
    expect(mocks.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it('is not an open text sender: other links or a missing portal link are refused before any reservation', async () => {
    for (const text of ['Hello', 'Visit https://evil.example/portal', 'Portal https://app.saidentalcare.in/portal and www.evil.com', 'Portal https://app.saidentalcare.in/portal#t=abc']) {
      const res = await POST(req({ ...BODY, text }));
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe('welcome_text_not_allowed');
    }
    expect(mocks.beginSend).not.toHaveBeenCalled();
    expect(mocks.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it('a replayed key returns the stored outcome without checking or sending again', async () => {
    mocks.beginSend.mockResolvedValue({ kind: 'replay', response: new Response('{}', { status: 201 }) });
    expect((await POST(req())).status).toBe(201);
    expect(mocks.assertWelcomeAllowed).not.toHaveBeenCalled();
    expect(mocks.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it('a safeguard refusal is definite (403, recorded failed) and nothing is sent', async () => {
    for (const code of ['welcome_disabled', 'welcome_staff_handling', 'welcome_already_sent', 'welcome_not_eligible'] as const) {
      mocks.assertWelcomeAllowed.mockRejectedValueOnce(welcomeRefusal(code));
      const res = await POST(req());
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe(code);
    }
    expect(mocks.settled.every((s) => s.status === 'failed')).toBe(true);
    expect(mocks.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it('consent, testing and free-window refusals from the send core stay definite', async () => {
    mocks.sendMessageToConversation.mockRejectedValueOnce(new SendMessageError('contact_opted_out', 'no', 403));
    const res = await POST(req());
    expect(res.status).toBe(403);
    expect(mocks.settled[0]).toMatchObject({ status: 'failed', code: 'contact_opted_out' });
    expect(new KareOpsPolicyError('service_window_closed', 'x').status).toBe(403);
  });

  it('SDC 9C: hosted development sends through the acceptance sender as a welcome (its own switch and budget feature)', async () => {
    vi.stubEnv('SDC_ENV', 'development');
    vi.stubEnv('NODE_ENV', 'production');
    try {
      expect((await POST(req())).status).toBe(201);
      expect(mocks.sendMessageToConversation.mock.calls[0][2]).toMatchObject({ messageType: 'text', hostedSource: 'welcome', clientReference: KEY });
      // A refusal from the hosted send context (switch off) is definite: recorded failed, nothing sent.
      mocks.sendMessageToConversation.mockRejectedValueOnce(new SendMessageError('testing_message_not_allowed', 'Hosted welcome automation is off on this deployment. Nothing was sent.', 403));
      const res = await POST(req());
      expect(res.status).toBe(403);
      expect(mocks.settled.at(-1)).toMatchObject({ status: 'failed', code: 'testing_message_not_allowed' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('an ambiguous Meta outcome is unknown and never retried', async () => {
    mocks.sendMessageToConversation.mockRejectedValueOnce(new SendMessageError('meta_error', 'timeout', 502, { cause: new Error('timeout') }));
    const res = await POST(req());
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe('outcome_unknown');
    expect(mocks.sendMessageToConversation).toHaveBeenCalledTimes(1);
    expect(mocks.settled[0].status).toBe('unknown');
  });
});
