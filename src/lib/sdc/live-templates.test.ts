// SDC Phases 9B.2 / 9C / 9D — budgeted live utility templates and the Dental automation sources.
// Mocked Meta (fetch) and a mocked service-role client (budget RPCs) only. Nothing reaches Meta or a database.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { classifySendError } from '@/lib/sdc/idempotency';
import { accountOutboundAvailability, hostedSendContext, liveBudgetSender, outboundAvailability } from '@/lib/sdc/testing-mode';
import { senderBudgetFeature, senderBudgetView } from '@/lib/sdc/sender-budget';
import { templateContentHash, utilityTemplateDelivery } from '@/lib/sdc/utility-templates';
import { welcomeAutomationEnabled } from '@/lib/sdc/welcome';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';

const { admin } = vi.hoisted(() => ({
  admin: {
    rpc: vi.fn(async (_name: string, _args: Record<string, unknown>): Promise<{ data: unknown; error: unknown }> => ({ data: null, error: null })),
    attempt: null as Record<string, unknown> | null,
  },
}));
vi.mock('@/lib/flows/admin-client', () => {
  const builder: Record<string, unknown> = {};
  for (const name of ['from', 'update', 'eq', 'in', 'select']) builder[name] = () => builder;
  builder.maybeSingle = async () => ({ data: admin.attempt, error: null });
  builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: [], error: null });
  builder.rpc = (name: string, args: Record<string, unknown>) => admin.rpc(name, args);
  return { supabaseAdmin: () => builder };
});
vi.mock('@/lib/whatsapp/message-status-sync', () => ({ applyPendingMessageStatuses: vi.fn(async () => undefined) }));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v, encrypt: (v: string) => v, isLegacyFormat: () => false }));
const { templateRow } = vi.hoisted(() => ({ templateRow: { current: null as Record<string, unknown> | null } }));
vi.mock('@/lib/whatsapp/template-body', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/template-body')>()),
  resolveTemplateRow: vi.fn(async (_db: unknown, _account: string, name: string, language?: string | null) => (
    templateRow.current && templateRow.current.name === name
      ? { row: templateRow.current, language: language || 'en_US', malformed: false }
      : { row: null, language: language || 'en_US', malformed: false })),
}));

const account = '11111111-2222-4333-8444-555555555555';
const ATTEMPT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const live = {
  SDC_ENV: 'development', NODE_ENV: 'production', SDC_MESSAGING_ENABLED: 'true', SDC_WHATSAPP_ACCEPTANCE: 'live_business',
  KAREOPS_TEST_ACCOUNT_ID: account, KAREOPS_TEST_WABA_ID: '123', KAREOPS_TEST_PHONE_NUMBER_ID: '456',
  KAREOPS_PRODUCTION_WABA_ID: '900', KAREOPS_PRODUCTION_PHONE_NUMBER_ID: '901', KAREOPS_TEST_RECIPIENTS: '+919800000001',
  SDC_UTILITY_TEMPLATES: 'enabled', SDC_LIVE_UTILITY_TEMPLATES: 'enabled', SDC_UTILITY_TEMPLATE_ALLOWLIST: 'appointment_update:en_US',
};
const ROW = {
  id: 'tpl-1', name: 'appointment_update', language: 'en_US', category: 'Utility', status: 'APPROVED',
  header_type: null, header_content: null, body_text: 'Hello {{1}}, your appointment is on {{2}}.', footer_text: null, buttons: [],
};
const META_TEMPLATE = { name: 'appointment_update', language: 'en_US', status: 'APPROVED', category: 'UTILITY',
  components: [{ type: 'BODY', text: 'Hello {{1}}, your appointment is on {{2}}.' }] };
const LIVE_WABA = { id: '123', primary_funding_id: '789', phone_numbers: { data: [{ id: '456', account_mode: 'LIVE' }] } };

const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => Response.json({ messages: [{ id: 'wamid.live' }] }));
const posts = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/messages'));
const rpcNames = () => admin.rpc.mock.calls.map(([name]) => name);
const graph = () => {
  fetchMock.mockResolvedValueOnce(Response.json({ data: [META_TEMPLATE] }));
  fetchMock.mockResolvedValueOnce(Response.json(LIVE_WABA));
};

function fakeDb() {
  const db = {
    from(table: string) {
      const builder: Record<string, unknown> = {};
      for (const name of ['select', 'in', 'order', 'limit', 'update', 'eq', 'insert']) builder[name] = () => builder;
      builder.maybeSingle = async () => ({ data: null, error: null });
      builder.single = async () => ({
        data: table === 'conversations' ? { id: 'cv-1', contact: { id: 'ct-1', phone: '919800000001' } }
          : table === 'whatsapp_config' ? { id: 'cfg', waba_id: '123', phone_number_id: '456', access_token: 'synthetic' } : { id: 'msg-1' },
        error: null,
      });
      builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: [], error: null });
      return builder;
    },
  };
  return db as unknown as SupabaseClient;
}

const send = (overrides: Record<string, unknown> = {}) => sendMessageToConversation(fakeDb(), account, {
  conversationId: 'cv-1', messageType: 'template', templateName: 'appointment_update', templateLanguage: 'en_US',
  templateParams: ['Asha', '20 Dec 10:30'], hostedSource: 'dental', clientReference: 'sdc:000000000000000000000001:000000000000000000000002',
  templateContentHash: templateContentHash(ROW as never), ...overrides,
});

beforeEach(() => {
  templateRow.current = { ...ROW };
  admin.attempt = null;
  admin.rpc.mockImplementation(async (name: string) => ({ data: name === 'sdc_reserve_sender_budget' ? ATTEMPT : true, error: null }));
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  for (const [name, value] of Object.entries(live)) vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('9B.2 switches', () => {
  it('needs the live switch on top of the 9B.1 switches, and leaves the test-sender stage unchanged', () => {
    expect(utilityTemplateDelivery(live)).toMatchObject({ enabled: true, live: true });
    for (const change of [{ SDC_LIVE_UTILITY_TEMPLATES: '' }, { SDC_LIVE_UTILITY_TEMPLATES: 'true' }, { SDC_UTILITY_TEMPLATES: '' },
      { SDC_UTILITY_TEMPLATE_ALLOWLIST: '' }, { SDC_ENV: 'production' }, { NODE_ENV: 'development' }, { SDC_WHATSAPP_ACCEPTANCE: 'simulation' }]) {
      expect(utilityTemplateDelivery({ ...live, ...change }).enabled).toBe(false);
    }
    // The live switch never widens the unfunded test sender, and is not needed there.
    expect(utilityTemplateDelivery({ ...live, SDC_WHATSAPP_ACCEPTANCE: 'meta_test_text' })).toMatchObject({ enabled: true, live: false });
    expect(utilityTemplateDelivery({ ...live, SDC_WHATSAPP_ACCEPTANCE: 'meta_test_text', SDC_LIVE_UTILITY_TEMPLATES: '' })).toMatchObject({ enabled: true, live: false });
    expect(outboundAvailability(account, live)).toMatchObject({ utilityTemplates: true, liveUtilityTemplates: true, welcomeAutomation: false, reminderTemplates: false });
    expect(outboundAvailability(account, { ...live, SDC_LIVE_UTILITY_TEMPLATES: '' })).toMatchObject({ utilityTemplates: false, liveUtilityTemplates: false });
    // A live sender not separated from production refuses everything.
    expect(outboundAvailability(account, { ...live, KAREOPS_PRODUCTION_PHONE_NUMBER_ID: '456' })).toMatchObject({ enabled: false, utilityTemplates: false });
    expect(liveBudgetSender(account, live)).toMatchObject({ phoneNumberId: '456' });
    expect(liveBudgetSender('other', live)).toBeNull();
    expect(liveBudgetSender(account, { ...live, SDC_WHATSAPP_ACCEPTANCE: 'meta_test_text' })).toBeNull();
  });

  it('maps each source and kind to its own budget feature', () => {
    expect(senderBudgetFeature('inbox', 'text')).toBe('manual_text');
    expect(senderBudgetFeature('dental', 'image')).toBe('manual_media');
    expect(senderBudgetFeature('dental', 'template')).toBe('utility_template');
    expect(senderBudgetFeature('inbox', 'template')).toBe('utility_template');
    expect(senderBudgetFeature('welcome', 'text')).toBe('welcome');
    expect(senderBudgetFeature('reminder', 'template')).toBe('reminder');
    // SDC 9E/9F (sdc_009): workflows and Flow messages never draw on a manual feature.
    expect(senderBudgetFeature('workflow', 'text')).toBe('automation');
    expect(senderBudgetFeature('workflow', 'template')).toBe('automation_template');
    expect(senderBudgetFeature('flow', 'interactive')).toBe('meta_flow');
  });
});

describe('9B.2 live template submission', () => {
  it('reserves the template budget, tags the request and links the accepted message', async () => {
    graph();
    await expect(send()).resolves.toMatchObject({ whatsappMessageId: 'wamid.live' });
    const reserve = admin.rpc.mock.calls.find(([name]) => name === 'sdc_reserve_sender_budget')?.[1];
    expect(reserve).toMatchObject({ p_phone: '456', p_waba: '123', p_account: account, p_feature: 'utility_template',
      p_key: 'sdc:000000000000000000000001:000000000000000000000002' });
    expect(JSON.parse(String(posts()[0][1]?.body))).toMatchObject({ type: 'template', biz_opaque_callback_data: `sdc8e:${ATTEMPT}` });
    expect(admin.rpc.mock.calls.find(([name]) => name === 'sdc_accept_sender_attempt')?.[1]).toMatchObject({ p_id: ATTEMPT, p_message: 'wamid.live' });
    expect(rpcNames()).not.toContain('sdc_release_sender_attempt');
  });

  it('fails closed before Meta when the budget, approval or duplicate check refuses', async () => {
    admin.rpc.mockImplementation(async () => ({ data: null, error: null }));
    graph();
    await expect(send()).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    admin.rpc.mockImplementation(async () => ({ data: null, error: { message: 'unavailable' } }));
    graph();
    await expect(send()).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    expect(posts()).toHaveLength(0);
  });

  it('releases the hold only for a definite Meta refusal; an unknown outcome keeps it and is never retried', async () => {
    graph();
    fetchMock.mockResolvedValueOnce(Response.json({ error: { code: 131026, message: 'Undeliverable' } }, { status: 400 }));
    await expect(send()).rejects.toBeTruthy();
    expect(admin.rpc.mock.calls.find(([name]) => name === 'sdc_release_sender_attempt')?.[1]).toMatchObject({ p_id: ATTEMPT, p_phone: '456', p_account: account });

    admin.rpc.mockClear();
    graph();
    fetchMock.mockResolvedValueOnce(new Response('busy', { status: 503 }));
    const busy = await send().catch((error) => error);
    expect(classifySendError(busy)).toMatchObject({ outcome: 'unknown' });
    graph();
    fetchMock.mockRejectedValueOnce(new Error('socket hang up'));
    const lost = await send().catch((error) => error);
    expect(classifySendError(lost)).toMatchObject({ outcome: 'unknown' });
    expect(rpcNames()).not.toContain('sdc_release_sender_attempt');
    expect(rpcNames()).not.toContain('sdc_accept_sender_attempt');
    expect(posts()).toHaveLength(3);
  });

  it('refuses a template the live revalidation did not approve, and a non-allowlisted one, before reserving', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ ...META_TEMPLATE, category: 'MARKETING' }] }));
    await expect(send()).rejects.toMatchObject({ code: 'template_changed' });
    templateRow.current = { ...ROW, name: 'other_update' };
    await expect(send({ templateName: 'other_update' })).rejects.toMatchObject({ code: 'template_not_allowed' });
    expect(rpcNames()).not.toContain('sdc_reserve_sender_budget');
    expect(posts()).toHaveLength(0);
  });

  it('describes reserved, released, settled and delivered evidence without patient data', () => {
    const base = { feature: 'utility_template', reserved_micros: '1500000', settled_micros: null, rate_card_ref: 'rate-card-2026-12',
      accepted_at: null, delivered_at: null, failed_at: null, released_at: null };
    expect(senderBudgetView(base)).toEqual({ state: 'reserved', feature: 'utility_template', currency: 'INR', reserved_micros: 1_500_000, settled_micros: null, rate_card_ref: 'rate-card-2026-12' });
    expect(senderBudgetView({ ...base, accepted_at: 'x' })?.state).toBe('accepted');
    expect(senderBudgetView({ ...base, accepted_at: 'x', failed_at: 'y' })?.state).toBe('failed');
    expect(senderBudgetView({ ...base, accepted_at: 'x', delivered_at: 'y' })?.state).toBe('delivered');
    expect(senderBudgetView({ ...base, accepted_at: 'x', delivered_at: 'y', settled_micros: '1100000' })).toMatchObject({ state: 'settled', settled_micros: 1_100_000 });
    expect(senderBudgetView({ ...base, released_at: 'x' })?.state).toBe('released');
    expect(senderBudgetView(null)).toBeNull();
  });
});

describe('9B.2 live readiness per budget feature', () => {
  const budget = (changes: Record<string, unknown> = {}) => ({ waba_id: '123', enabled: true, expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    features: ['manual_text', 'utility_template', 'welcome', 'reminder'], daily_used: 0, monthly_used: 0, daily_limit: 10_000_000,
    monthly_limit: 50_000_000, service_ceiling: 100_000, template_ceiling: 2_000_000, unresolved: 0, ...changes });
  const db = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { waba_id: '123', phone_number_id: '456' }, error: null }) }) }) }) } as unknown as SupabaseClient;
  const ready = async (changes: Record<string, unknown>, env: Record<string, string> = {}) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    admin.rpc.mockImplementation(async () => ({ data: [budget(changes)], error: null }));
    return accountOutboundAvailability(db, account);
  };

  it('offers live templates only with the utility_template feature and a template ceiling with room left', async () => {
    expect(await ready({})).toMatchObject({ enabled: true, utilityTemplates: true, liveUtilityTemplates: true });
    expect(await ready({ template_ceiling: null })).toMatchObject({ enabled: true, utilityTemplates: false });
    expect(await ready({ features: ['manual_text'] })).toMatchObject({ enabled: true, utilityTemplates: false });
    expect(await ready({ daily_used: 9_000_000 })).toMatchObject({ enabled: true, utilityTemplates: false });
    expect(await ready({ features: ['utility_template'] })).toMatchObject({ enabled: false, utilityTemplates: false });
    expect(await ready({ expires_at: new Date(Date.now() - 1000).toISOString() })).toMatchObject({ enabled: false, utilityTemplates: false });
  });

  it('reports welcome and reminder readiness only with their own switches and features', async () => {
    expect(await ready({})).toMatchObject({ welcomeAutomation: false, reminderTemplates: false });
    const on = { SDC_WELCOME_AUTOMATION: 'enabled', SDC_REMINDER_AUTOMATION: 'enabled' };
    expect(await ready({}, on)).toMatchObject({ welcomeAutomation: true, reminderTemplates: true });
    expect(await ready({ features: ['manual_text', 'utility_template'] }, on)).toMatchObject({ welcomeAutomation: false, reminderTemplates: false });
    expect(await ready({ template_ceiling: null }, on)).toMatchObject({ welcomeAutomation: true, reminderTemplates: false });
  });
});

describe('9C/9D Dental automation sources', () => {
  it('refuses welcome and reminder sources unless their own switch is on, and pins their message kind', () => {
    expect(() => hostedSendContext(account, 'text', 'welcome')).toThrow(/welcome automation is off/);
    expect(() => hostedSendContext(account, 'template', 'reminder')).toThrow(/reminder automation is off/);
    expect(() => hostedSendContext(account, 'text', 'automation' as never)).toThrow(/only manual requests/);
    vi.stubEnv('SDC_WELCOME_AUTOMATION', 'enabled');
    vi.stubEnv('SDC_REMINDER_AUTOMATION', 'enabled');
    expect(hostedSendContext(account, 'text', 'welcome')).toMatchObject({ source: 'welcome', mode: 'live_business' });
    expect(() => hostedSendContext(account, 'template', 'welcome')).toThrow(/message type is disabled/);
    expect(hostedSendContext(account, 'template', 'reminder')).toMatchObject({ source: 'reminder' });
    expect(() => hostedSendContext(account, 'text', 'reminder')).toThrow(/message type is disabled/);
    // Reminders need the template stage: without utility templates they stay off.
    vi.stubEnv('SDC_LIVE_UTILITY_TEMPLATES', '');
    expect(() => hostedSendContext(account, 'template', 'reminder')).toThrow(/reminder automation is off/);
    // Simulation: reminders only with template simulation; never in production.
    vi.stubEnv('SDC_WHATSAPP_ACCEPTANCE', 'simulation');
    expect(outboundAvailability(account).reminderTemplates).toBe(false);
    vi.stubEnv('KAREOPS_SIMULATE_TEMPLATES', 'true');
    expect(outboundAvailability(account).reminderTemplates).toBe(true);
    expect(outboundAvailability(account, { ...live, SDC_ENV: 'production', SDC_REMINDER_AUTOMATION: 'enabled' }).reminderTemplates).toBe(false);
  });

  it('reserves the reminder and welcome features, never a manual one', async () => {
    vi.stubEnv('SDC_REMINDER_AUTOMATION', 'enabled');
    graph();
    await send({ hostedSource: 'reminder', clientReference: 'sdcr:000000000000000000000001:000000000000000000000003' });
    expect(admin.rpc.mock.calls.find(([name]) => name === 'sdc_reserve_sender_budget')?.[1]).toMatchObject({ p_feature: 'reminder' });
    // A reminder must carry the confirmed content hash, like every Dental template.
    await expect(send({ hostedSource: 'reminder', templateContentHash: null, clientReference: 'sdcr:000000000000000000000001:000000000000000000000004' }))
      .rejects.toMatchObject({ code: 'template_changed' });
  });

  it('turns hosted welcome on only with SDC_WELCOME_AUTOMATION, independent of the global automation lock', () => {
    expect(welcomeAutomationEnabled(live)).toBe(false);
    expect(welcomeAutomationEnabled({ ...live, SDC_WELCOME_AUTOMATION: 'enabled' })).toBe(true);
    expect(welcomeAutomationEnabled({ ...live, SDC_WELCOME_AUTOMATION: 'enabled', SDC_WHATSAPP_ACCEPTANCE: '' })).toBe(false);
    expect(welcomeAutomationEnabled({ ...live, KAREOPS_AUTOMATED_MESSAGING: 'enabled', KAREOPS_WELCOME_AUTOMATION: 'enabled' })).toBe(false);
    expect(welcomeAutomationEnabled({ SDC_ENV: 'production', NODE_ENV: 'production', SDC_WELCOME_AUTOMATION: 'enabled' })).toBe(false);
    // Outside SDC deployments the 6B.4 switches are unchanged.
    expect(welcomeAutomationEnabled({ KAREOPS_AUTOMATED_MESSAGING: 'enabled', KAREOPS_WELCOME_AUTOMATION: 'enabled' })).toBe(true);
  });
});
