// KareOps Connect — manual testing mode: allowlist at the Meta chokepoint,
// message-kind limits, restricted policy and suspended automation.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  assertManualTestingSend,
  automationSuspended,
  manualTestingMode,
  manualTestingRefusal,
} from '@/lib/sdc/testing-mode';
import { KareOpsPolicyError, RESTRICTED_POLICY } from '@/lib/sdc/policy';
import { sendMediaMessage, sendTextMessage, sendTypingIndicator } from '@/lib/whatsapp/meta-api';
import { sendMessageToConversation, SendMessageError } from '@/lib/whatsapp/send-message';
import { runAutomationsForTrigger, resumeAwaitingReply, resumePendingExecution } from '@/lib/automations/engine';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply';

const { adminCalls, countingAdmin } = vi.hoisted(() => {
  const adminCalls = { count: 0 };
  const countingAdmin = () => {
    adminCalls.count++;
    throw new Error('service-role client must not be used while suspended');
  };
  return { adminCalls, countingAdmin };
});
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: countingAdmin }));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: countingAdmin }));
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: countingAdmin }));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v, encrypt: (v: string) => v, isLegacyFormat: () => false }));
vi.mock('@/lib/whatsapp/conversation-scope', () => ({ assertConversationInAccount: vi.fn(async () => undefined) }));

const ON = { KAREOPS_MANUAL_TESTING: 'on', KAREOPS_TEST_RECIPIENTS: '+91 98000 00001, not-a-phone, 15550001111' };
const fetchMock = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.ok' }] }), { status: 200 }));

beforeEach(() => {
  adminCalls.count = 0;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('KAREOPS_MANUAL_TESTING', ON.KAREOPS_MANUAL_TESTING);
  vi.stubEnv('KAREOPS_TEST_RECIPIENTS', ON.KAREOPS_TEST_RECIPIENTS);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('configuration', () => {
  it('is off unless enabled, and ignores entries that are not phone numbers', () => {
    expect(manualTestingMode({}).enabled).toBe(false);
    const mode = manualTestingMode(ON);
    expect(mode.enabled).toBe(true);
    expect([...mode.recipients].sort()).toEqual(['15550001111', '919800000001']);
  });
});

describe('Meta /messages chokepoint', () => {
  const text = (to: string) => ({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body: 'hi' } });

  it('allows text to an allowlisted number and refuses everyone else', () => {
    expect(() => assertManualTestingSend(text('919800000001'), ON)).not.toThrow();
    expect(() => assertManualTestingSend(text('919800000002'), ON)).toThrow(KareOpsPolicyError);
    expect(() => assertManualTestingSend({ type: 'text', recipient: 'IN.abc123' }, ON)).toThrow(/test recipient list/);
  });

  it('refuses media and interactive messages even to an allowlisted number', () => {
    for (const type of ['image', 'document', 'audio', 'video', 'interactive', 'location']) {
      expect(() => assertManualTestingSend({ ...text('919800000001'), type }, ON)).toThrow(/only text/);
    }
  });

  it('lets read receipts and typing indicators through, and does nothing when off', () => {
    expect(() => assertManualTestingSend({ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.in' }, ON)).not.toThrow();
    expect(() => assertManualTestingSend(text('919800000002'), {})).not.toThrow();
  });

  it('is wired into the real send helpers: nothing reaches fetch for a refused send', async () => {
    await expect(sendTextMessage({ phoneNumberId: 'pn', accessToken: 't', to: '919800000002', text: 'hi' })).rejects.toMatchObject({
      code: 'testing_recipient_not_allowed',
    });
    await expect(
      sendMediaMessage({ phoneNumberId: 'pn', accessToken: 't', accountId: 'acct', to: '919800000001', kind: 'image', link: 'https://example.test/a.png' }),
    ).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    expect(fetchMock).not.toHaveBeenCalled();

    await sendTextMessage({ phoneNumberId: 'pn', accessToken: 't', to: '919800000001', text: 'hi' });
    await sendTypingIndicator({ phoneNumberId: 'pn', accessToken: 't', messageId: 'wamid.in' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('message kinds', () => {
  it('allows text and synced APPROVED utility templates only', () => {
    expect(manualTestingRefusal({ messageType: 'text' }, ON)).toBeNull();
    expect(manualTestingRefusal({ messageType: 'template', template: { category: 'UTILITY', status: 'APPROVED' } }, ON)).toBeNull();
    for (const template of [null, { category: 'MARKETING', status: 'APPROVED' }, { category: 'UTILITY', status: 'PENDING' }, { category: 'AUTHENTICATION', status: 'APPROVED' }]) {
      expect(manualTestingRefusal({ messageType: 'template', template }, ON)?.code).toBe('testing_template_not_allowed');
    }
    expect(manualTestingRefusal({ messageType: 'image' }, ON)?.code).toBe('testing_message_not_allowed');
    expect(manualTestingRefusal({ messageType: 'template', template: null }, {})).toBeNull();
  });

  it('resolves the feature policy to RESTRICTED whatever the account row says', async () => {
    // vitest-setup.ts stubs the policy module; the real one is needed here.
    const real = await vi.importActual<typeof import('@/lib/sdc/policy')>('@/lib/sdc/policy');
    const db = { from: () => { throw new Error('policy row must not be read'); } } as unknown as SupabaseClient;
    expect(await real.getKareOpsPolicy('acct', db)).toEqual(RESTRICTED_POLICY);
    await expect(real.assertMessageAllowed('acct', { messageType: 'template', template: { category: 'MARKETING', status: 'APPROVED' } })).rejects.toMatchObject({
      code: 'testing_template_not_allowed',
    });
  });
});

describe('dashboard and API sends', () => {
  function db(): SupabaseClient {
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      in: () => builder,
      update: () => builder,
      insert: () => builder,
      maybeSingle: async () => ({ data: null, error: null }),
      single: async () => ({ data: { id: 'cv-1', phone_number_id: 'pn', access_token: 't', contact: { id: 'ct-1', phone: '919800000002' } }, error: null }),
      then: (resolve: (r: { data: unknown[]; error: null }) => unknown) => resolve({ data: [], error: null }),
    };
    return { from: () => builder, rpc: async () => ({ data: null, error: null }) } as unknown as SupabaseClient;
  }

  it('refuses a non-allowlisted contact as a definite (non-retryable) failure before Meta', async () => {
    const err = await sendMessageToConversation(db(), 'acct', { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }).catch((e) => e);
    expect(err).toBeInstanceOf(SendMessageError);
    expect(err).toMatchObject({ code: 'testing_recipient_not_allowed', status: 403 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('automated messaging lock (independent of testing mode)', () => {
  it('stays off with testing mode off unless KAREOPS_AUTOMATED_MESSAGING and KAREOPS_GENERAL_AUTOMATION are enabled', () => {
    expect(automationSuspended('test', {})).toBe(true);
    expect(automationSuspended('test', { KAREOPS_AUTOMATED_MESSAGING: 'on' })).toBe(true);
    // SDC 6B.5: the global lock alone (as set for the welcome) no longer starts automations, flows or AI.
    expect(automationSuspended('test', { KAREOPS_AUTOMATED_MESSAGING: 'enabled' })).toBe(true);
    expect(automationSuspended('test', { KAREOPS_AUTOMATED_MESSAGING: 'enabled', KAREOPS_WELCOME_AUTOMATION: 'enabled' })).toBe(true);
    expect(automationSuspended('test', { KAREOPS_GENERAL_AUTOMATION: 'enabled' })).toBe(true);
    expect(automationSuspended('test', { KAREOPS_AUTOMATED_MESSAGING: 'enabled', KAREOPS_GENERAL_AUTOMATION: 'true' })).toBe(true);
    expect(automationSuspended('test', { KAREOPS_AUTOMATED_MESSAGING: 'enabled', KAREOPS_GENERAL_AUTOMATION: 'enabled' })).toBe(false);
    // Testing mode still wins over an explicit enable.
    expect(automationSuspended('test', { KAREOPS_AUTOMATED_MESSAGING: 'enabled', KAREOPS_GENERAL_AUTOMATION: 'enabled', KAREOPS_MANUAL_TESTING: 'on' })).toBe(true);
  });

  it('enabling the welcome (global lock + welcome switch) leaves every automation, flow, AI reply and cron off', async () => {
    vi.stubEnv('KAREOPS_MANUAL_TESTING', '');
    vi.stubEnv('KAREOPS_AUTOMATED_MESSAGING', 'enabled');
    vi.stubEnv('KAREOPS_WELCOME_AUTOMATION', 'enabled');
    vi.stubEnv('KAREOPS_GENERAL_AUTOMATION', '');
    await runAutomationsForTrigger({ accountId: 'acct', userId: 'u', contactId: 'ct-1', triggerType: 'new_message_received' } as never);
    expect(await resumeAwaitingReply({ accountId: 'acct', contactId: 'ct-1' } as never)).toBe(false);
    expect(await dispatchInboundToFlows({ accountId: 'acct', contactId: 'ct-1', isFirstInboundMessage: true } as never)).toMatchObject({ consumed: false });
    await dispatchInboundToAiReply({ accountId: 'acct', conversationId: 'cv-1', contactId: 'ct-1' } as never);
    vi.stubEnv('AUTOMATION_CRON_SECRET', 'cron-secret-for-test');
    const res = await (await import('@/app/api/automations/cron/route')).GET(new Request('http://local.test/cron', { headers: { 'x-cron-secret': 'cron-secret-for-test' } }));
    expect(await res.json()).toEqual({ suspended: 'automated_messaging_off' });
    expect(adminCalls.count).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('switching testing mode off does not resume pending automations, flows or AI replies', async () => {
    vi.stubEnv('KAREOPS_MANUAL_TESTING', '');
    vi.stubEnv('KAREOPS_AUTOMATED_MESSAGING', '');
    await resumePendingExecution({ id: 'p', automation_id: 'a', account_id: 'acct', user_id: 'u', contact_id: null, log_id: null, parent_step_id: null, branch: null, next_step_position: 0, parked_step_id: null, context: {} } as never);
    await runAutomationsForTrigger({ accountId: 'acct', userId: 'u', contactId: 'ct-1', triggerType: 'new_message_received' } as never);
    expect(await resumeAwaitingReply({ accountId: 'acct', contactId: 'ct-1' } as never)).toBe(false);
    expect(await dispatchInboundToFlows({ accountId: 'acct', contactId: 'ct-1', isFirstInboundMessage: true } as never)).toMatchObject({ consumed: false });
    await dispatchInboundToAiReply({ accountId: 'acct', conversationId: 'cv-1', contactId: 'ct-1' } as never);
    vi.stubEnv('AUTOMATION_CRON_SECRET', 'cron-secret-for-test');
    const res = await (await import('@/app/api/automations/cron/route')).GET(new Request('http://local.test/cron', { headers: { 'x-cron-secret': 'cron-secret-for-test' } }));
    expect(await res.json()).toEqual({ suspended: 'automated_messaging_off' });
    expect(adminCalls.count).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('automated messaging is suspended at the execution layer', () => {
  it('automations, flows and AI replies return before touching the database', async () => {
    await runAutomationsForTrigger({ accountId: 'acct', userId: 'u', contactId: 'ct-1', triggerType: 'new_message_received' } as never);
    await resumePendingExecution({ id: 'p', automation_id: 'a', account_id: 'acct', user_id: 'u', contact_id: null, log_id: null, parent_step_id: null, branch: null, next_step_position: 0, parked_step_id: null, context: {} } as never);
    expect(await resumeAwaitingReply({ accountId: 'acct', contactId: 'ct-1' } as never)).toBe(false);
    expect(await dispatchInboundToFlows({ accountId: 'acct', contactId: 'ct-1', isFirstInboundMessage: true } as never)).toMatchObject({ consumed: false });
    await dispatchInboundToAiReply({ accountId: 'acct', conversationId: 'cv-1', contactId: 'ct-1' } as never);
    expect(adminCalls.count).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the cron drains leave due work untouched', async () => {
    vi.stubEnv('AUTOMATION_CRON_SECRET', 'cron-secret-for-test');
    const req = () => new Request('http://local.test/cron', { headers: { 'x-cron-secret': 'cron-secret-for-test' } });
    for (const mod of [await import('@/app/api/automations/cron/route'), await import('@/app/api/flows/cron/route')]) {
      const res = await mod.GET(req());
      expect(await res.json()).toEqual({ suspended: 'automated_messaging_off' });
    }
    expect(adminCalls.count).toBe(0);
  });
});
