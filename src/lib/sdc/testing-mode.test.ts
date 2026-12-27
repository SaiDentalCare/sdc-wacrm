// KareOps Connect — manual testing mode: allowlist at the Meta chokepoint,
// message-kind limits, restricted policy and suspended automation.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  assertManualTestingSend,
  acceptanceSimulationEnabled,
  assertHostedRequestMode,
  assertSimulatedTemplate,
  automationSuspended,
  hostedSendContext,
  outboundAvailability,
  manualTestingMode,
  manualTestingRefusal,
} from '@/lib/sdc/testing-mode';
import { KareOpsPolicyError, RESTRICTED_POLICY } from '@/lib/sdc/policy';
import { isRejectedDashboardSend } from '@/lib/sdc/dashboard-send';
import { sendFlowMessage, sendMediaMessage, sendTextMessage, sendTypingIndicator } from '@/lib/whatsapp/meta-api';
import { sendMessageToConversation, SendMessageError } from '@/lib/whatsapp/send-message';
import { runAutomationsForTrigger, resumeAwaitingReply, resumePendingExecution } from '@/lib/automations/engine';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply';

const { adminCalls, countingAdmin, budgetRpc } = vi.hoisted(() => {
  const adminCalls = { count: 0 };
  const budgetRpc = vi.fn();
  const countingAdmin = () => {
    adminCalls.count++;
    throw new Error('service-role client must not be used while suspended');
  };
  return { adminCalls, countingAdmin, budgetRpc };
});
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: countingAdmin }));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: countingAdmin }));
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => process.env.SDC_WHATSAPP_ACCEPTANCE === 'live_business' ? { rpc: budgetRpc } : countingAdmin(),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v, encrypt: (v: string) => v, isLegacyFormat: () => false }));
vi.mock('@/lib/whatsapp/conversation-scope', () => ({ assertConversationInAccount: vi.fn(async () => undefined) }));

const ON = { KAREOPS_MANUAL_TESTING: 'on', KAREOPS_TEST_RECIPIENTS: '+91 98000 00001, not-a-phone, 15550001111' };
const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ messages: [{ id: 'wamid.ok' }] }), { status: 200 }));

beforeEach(() => {
  adminCalls.count = 0;
  fetchMock.mockClear();
  budgetRpc.mockReset();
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

it('discards optimistic bubbles for definite refusals and retains uncertain outcomes', () => {
  expect(isRejectedDashboardSend(403, 'testing_message_not_allowed')).toBe(true);
  expect(isRejectedDashboardSend(503, 'consent_unavailable')).toBe(true);
  expect(isRejectedDashboardSend(502, 'outcome_unknown')).toBe(false);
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

describe('hosted Meta test sender', () => {
  const account = '11111111-2222-4333-8444-555555555555';
  const hosted = {
    SDC_ENV: 'development', NODE_ENV: 'production', SDC_MESSAGING_ENABLED: 'true',
    SDC_WHATSAPP_ACCEPTANCE: 'meta_test_text', KAREOPS_TEST_NO_FUNDING_VERIFIED: 'true', KAREOPS_TEST_ACCOUNT_ID: account,
    KAREOPS_TEST_WABA_ID: '123', KAREOPS_TEST_PHONE_NUMBER_ID: '456', KAREOPS_TEST_RECIPIENTS: '+919800000001',
  };
  const send = { phoneNumberId: '456', accessToken: 'synthetic', to: '919800000001', text: 'Synthetic acceptance' };
  beforeEach(() => { for (const [name, value] of Object.entries(hosted)) vi.stubEnv(name, value); });

  it('requires explicit configuration, a non-empty allowlist, and an approved manual account', () => {
    expect(outboundAvailability(account, hosted).enabled).toBe(true);
    for (const key of ['SDC_WHATSAPP_ACCEPTANCE', 'SDC_MESSAGING_ENABLED', 'KAREOPS_TEST_NO_FUNDING_VERIFIED', 'KAREOPS_TEST_WABA_ID', 'KAREOPS_TEST_PHONE_NUMBER_ID', 'KAREOPS_TEST_RECIPIENTS']) {
      expect(outboundAvailability(account, { ...hosted, [key]: '' }).enabled).toBe(false);
    }
    expect(outboundAvailability('other-account', hosted).enabled).toBe(false);
    expect(() => hostedSendContext(account, 'text')).toThrow(/only manual requests/);
    expect(() => hostedSendContext(account, 'template', 'dental')).toThrow(/message type is disabled/);
  });

  it('checks Meta sandbox membership before POST and ignores live or unverifiable senders', async () => {
    const sender = hostedSendContext(account, 'text', 'inbox')!;
    for (const data of [[{ id: '456', account_mode: 'LIVE' }], [{ id: '457', account_mode: 'SANDBOX' }], [{ id: '456' }]]) {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: '123', phone_numbers: { data } })));
      await expect(sendTextMessage({ ...send, hostedSender: sender })).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    }
    const testWaba = { id: '123', phone_numbers: { data: [{ id: '456', account_mode: 'SANDBOX' }] } };
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ...testWaba, primary_funding_id: '789' })));
    await expect(sendTextMessage({ ...send, hostedSender: sender })).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(testWaba)));
    await expect(sendTextMessage({ ...send, hostedSender: sender })).resolves.toEqual({ messageId: 'wamid.ok' });
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(fetchMock).toHaveBeenLastCalledWith(expect.stringMatching(/\/456\/messages$/), expect.objectContaining({ method: 'POST', redirect: 'error' }));
  });

  it('refuses unsupported entry points, recipient variants and production before any Meta request', async () => {
    const sender = hostedSendContext(account, 'text', 'dental')!;
    await expect(sendTextMessage(send)).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    await expect(sendTextMessage({ ...send, to: '919800000002', hostedSender: sender })).rejects.toMatchObject({ code: 'testing_recipient_not_allowed' });
    await expect(sendTextMessage({ ...send, phoneNumberId: '789', hostedSender: sender })).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    await expect(sendMediaMessage({ ...send, kind: 'image', link: 'https://example.invalid/synthetic.jpg', accountId: account })).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    vi.stubEnv('SDC_ENV', 'production');
    vi.stubEnv('KAREOPS_PAID_MESSAGING', 'enabled');
    await expect(sendTextMessage({ ...send, hostedSender: sender })).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('9E/9F: workflow and Flow sources need their own switches; Flow messages leave only from the Flow source', async () => {
    expect(() => hostedSendContext(account, 'text', 'workflow')).toThrow(/workflow automation is off/);
    expect(() => hostedSendContext(account, 'interactive', 'flow')).toThrow(/flow automation is off/);
    expect(outboundAvailability(account, hosted)).toMatchObject({ workflowAutomation: false, workflowTemplates: false, metaFlows: false });
    vi.stubEnv('SDC_WORKFLOW_AUTOMATION', 'enabled');
    vi.stubEnv('SDC_META_FLOWS', 'enabled');
    expect(hostedSendContext(account, 'text', 'workflow')).toMatchObject({ source: 'workflow' });
    expect(() => hostedSendContext(account, 'template', 'workflow')).toThrow(/message type is disabled/);
    expect(() => hostedSendContext(account, 'text', 'flow')).toThrow(/message type is disabled/);
    expect(() => hostedSendContext(account, 'interactive', 'inbox')).toThrow(/message type is disabled/);
    expect(() => hostedSendContext('other-account', 'interactive', 'flow')).toThrow(KareOpsPolicyError);
    const flowSender = hostedSendContext(account, 'interactive', 'flow')!;
    const inboxSender = hostedSendContext(account, 'text', 'inbox')!;
    const flow = { phoneNumberId: '456', accessToken: 'synthetic', to: '919800000001', flowId: '987654321', flowToken: 'sdcf1.synthetic', cta: 'Request appointment', bodyText: 'Tap below.' };
    await expect(sendFlowMessage({ ...flow, hostedSender: inboxSender })).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    // A caller that bypasses the type (no sender context) is still refused at runtime.
    await expect(sendFlowMessage(flow as Parameters<typeof sendFlowMessage>[0])).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    await expect(sendTextMessage({ ...send, hostedSender: flowSender })).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    await expect(sendFlowMessage({ ...flow, cta: 'x'.repeat(31), hostedSender: flowSender })).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: '123', phone_numbers: { data: [{ id: '456', account_mode: 'SANDBOX' }] } })));
    await expect(sendFlowMessage({ ...flow, hostedSender: flowSender })).resolves.toEqual({ messageId: 'wamid.ok' });
    const posted = JSON.parse(String((fetchMock.mock.calls.at(-1)?.[1] as RequestInit).body));
    expect(posted).toMatchObject({ type: 'interactive', interactive: { type: 'flow', action: { name: 'flow', parameters: {
      flow_message_version: '3', flow_id: '987654321', flow_cta: 'Request appointment', flow_action: 'data_exchange' } } } });
  });

  it('requires an independent inbox opt-in and a fresh private attachment for hosted media', async () => {
    expect(outboundAvailability(account, hosted).mediaEnabled).toBe(false);
    vi.stubEnv('KAREOPS_TEST_MEDIA_ENABLED', 'true');
    expect(() => hostedSendContext(account, 'image', 'dental')).toThrow(/message type is disabled/);
    const hostedSender = hostedSendContext(account, 'image', 'inbox')!;
    const media = { ...send, accountId: account, kind: 'image' as const, hostedSender };
    for (const link of ['https://external.invalid/file.png', `/api/media/chat-media/account-${account}/old.png`]) {
      await expect(sendMediaMessage({ ...media, link })).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    const access = vi.spyOn(await import('@/lib/storage/media-access'), 'resolveMetaMediaLink')
      .mockResolvedValue('https://test.supabase.co/synthetic-signed-media');
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      id: '123', phone_numbers: { data: [{ id: '456', account_mode: 'SANDBOX' }] },
    })));
    try {
      await expect(sendMediaMessage({ ...media, link: `/api/media/chat-media/account-${account}/sdc-acceptance/new.png` })).resolves.toEqual({ messageId: 'wamid.ok' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenLastCalledWith(expect.stringMatching(/\/456\/messages$/), expect.objectContaining({
        body: expect.stringContaining('"type":"image"'),
      }));
    } finally { access.mockRestore(); }
  });

  it('keeps simulation entirely in-process and modes bound to the request', async () => {
    vi.stubEnv('SDC_WHATSAPP_ACCEPTANCE', 'simulation');
    vi.stubEnv('KAREOPS_TEST_NO_FUNDING_VERIFIED', 'false');
    vi.stubEnv('KAREOPS_TEST_MEDIA_ENABLED', 'true');
    const sender = { ...hostedSendContext(account, 'text', 'inbox')!, requestKey: 'synthetic-acceptance' };
    expect(() => assertHostedRequestMode(sender, 'live_business')).toThrow(/mode changed/);
    expect(() => assertHostedRequestMode(sender, undefined)).toThrow(/mode changed/);
    expect(() => assertHostedRequestMode(sender, 'simulation')).not.toThrow();
    const first = await sendTextMessage({ ...send, hostedSender: sender });
    expect(first.messageId).toMatch(/^simulated:/);
    expect(await sendTextMessage({ ...send, hostedSender: sender })).toEqual(first);
    const document = { ...send, accountId: account, kind: 'document' as const, hostedSender: sender,
      link: `/api/media/chat-media/account-${account}/sdc-acceptance/synthetic.pdf` };
    await expect(sendMediaMessage(document)).resolves.toEqual(first);
    vi.stubEnv('KAREOPS_SIMULATION_RESULT', 'refused');
    await expect(sendTextMessage({ ...send, hostedSender: sender })).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    vi.stubEnv('KAREOPS_SIMULATION_RESULT', 'unknown');
    await expect(sendTextMessage({ ...send, hostedSender: sender })).rejects.toThrow(/unknown delivery/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('scopes simulation flags and template evidence to the approved account and exact configured language', () => {
    vi.stubEnv('SDC_WHATSAPP_ACCEPTANCE', 'simulation');
    vi.stubEnv('KAREOPS_SIMULATE_TEMPLATES', 'true');
    vi.stubEnv('KAREOPS_SIMULATION_TEMPLATES', 'marketing:synthetic_demo:en_US');
    const template = { name: 'synthetic_demo', language: 'en_US', category: 'MARKETING', status: 'APPROVED' };
    expect(acceptanceSimulationEnabled(account, 'KAREOPS_SIMULATE_TEMPLATES')).toBe(true);
    expect(acceptanceSimulationEnabled('wrong-account', 'KAREOPS_SIMULATE_TEMPLATES')).toBe(false);
    expect(() => assertSimulatedTemplate(template)).not.toThrow();
    for (const input of [{ language: 'en' }, { category: 'UTILITY' }, { status: 'PENDING' }, { header_type: 'document' }]) {
      expect(() => assertSimulatedTemplate({ ...template, ...input })).toThrow(/outside the simulation allowlist/);
    }
    expect(() => hostedSendContext(account, 'template', 'dental')).toThrow(/disabled/);
    vi.stubEnv('SDC_ENV', 'production');
    expect(acceptanceSimulationEnabled(account, 'KAREOPS_SIMULATE_TEMPLATES')).toBe(false);
  });

  it('refuses a missing or duplicate live reservation before POST and correlates only verified acceptance', async () => {
    vi.stubEnv('SDC_WHATSAPP_ACCEPTANCE', 'live_business');
    expect(outboundAvailability(account).enabled).toBe(false);
    vi.stubEnv('KAREOPS_PRODUCTION_WABA_ID', '123');
    vi.stubEnv('KAREOPS_PRODUCTION_PHONE_NUMBER_ID', '910');
    expect(outboundAvailability(account).enabled).toBe(false);
    vi.stubEnv('KAREOPS_PRODUCTION_WABA_ID', '911');
    expect(outboundAvailability(account).enabled).toBe(true);
    const sender = { ...hostedSendContext(account, 'text', 'dental')!, requestKey: 'synthetic-live-request' };
    const graph = () => Response.json({ id: '123', phone_numbers: { data: [{ id: '456', account_mode: 'LIVE' }] } });
    budgetRpc.mockResolvedValue({ data: null, error: null });
    fetchMock.mockResolvedValueOnce(graph());
    await expect(sendTextMessage({ ...send, hostedSender: sender })).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(budgetRpc).toHaveBeenCalledWith('sdc_reserve_sender_budget', expect.objectContaining({ p_phone: '456', p_key: sender.requestKey }));
    const reservation = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    budgetRpc.mockResolvedValueOnce({ data: reservation, error: null });
    fetchMock.mockResolvedValueOnce(graph());
    await expect(sendTextMessage({ ...send, hostedSender: sender })).resolves.toEqual({ messageId: 'wamid.ok' });
    expect(fetchMock).toHaveBeenLastCalledWith(expect.stringMatching(/\/456\/messages$/), expect.objectContaining({
      method: 'POST', body: expect.stringContaining(`"biz_opaque_callback_data":"sdc8e:${reservation}"`),
    }));
    fetchMock.mockResolvedValueOnce(graph());
    await expect(sendTextMessage({ ...send, hostedSender: sender })).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/messages'))).toHaveLength(1);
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
