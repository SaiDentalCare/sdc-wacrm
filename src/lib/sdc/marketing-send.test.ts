// SDC Phase 9H — a campaign recipient through the guarded send core and the Meta chokepoint: marketing consent,
// allowlisted MARKETING templates, the bound content hash, Meta's current definition and the campaign budget
// hold. Mocked Meta (fetch) and a mocked service-role client only. Nothing reaches Meta or a database.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { applyMarketingOptOutKeyword, parseMarketingOptOut, setMarketingConsent } from '@/lib/sdc/marketing-consent';
import { marketingCampaignDeployment } from '@/lib/sdc/marketing-templates';
import { senderBudgetFeature } from '@/lib/sdc/sender-budget';
import { hostedSendContext, outboundAvailability } from '@/lib/sdc/testing-mode';
import { templateContentHash } from '@/lib/sdc/utility-templates';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';

const { admin } = vi.hoisted(() => ({
  admin: {
    rpc: vi.fn<(name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>>(async () => ({ data: null, error: null })),
    marketing: [] as Record<string, unknown>[],
    tables: [] as string[],
  },
}));
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => {
    let table = '';
    const builder: Record<string, unknown> = {};
    for (const name of ['update', 'eq', 'in', 'select']) builder[name] = () => builder;
    builder.from = (name: string) => { table = name; admin.tables.push(name); return builder; };
    builder.maybeSingle = async () => ({ data: null, error: null });
    builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: table === 'sdc_marketing_consent' ? admin.marketing : [], error: null });
    builder.rpc = (name: string, args: Record<string, unknown>) => admin.rpc(name, args);
    return builder;
  },
}));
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
const CAMPAIGN = 'cccccccc-1111-4222-8333-444444444444';
const RECIPIENT = 'dddddddd-1111-4222-8333-444444444444';
const KEY = `sdcm:${CAMPAIGN}:${RECIPIENT}`;
const ATTEMPT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const live = {
  SDC_ENV: 'development', NODE_ENV: 'production', SDC_MESSAGING_ENABLED: 'true', SDC_WHATSAPP_ACCEPTANCE: 'live_business',
  KAREOPS_TEST_ACCOUNT_ID: account, KAREOPS_TEST_WABA_ID: '123', KAREOPS_TEST_PHONE_NUMBER_ID: '456',
  KAREOPS_PRODUCTION_WABA_ID: '900', KAREOPS_PRODUCTION_PHONE_NUMBER_ID: '901', KAREOPS_TEST_RECIPIENTS: '+919800000001',
  SDC_MARKETING_CAMPAIGNS: 'enabled', SDC_LIVE_MARKETING_CAMPAIGNS: 'enabled', SDC_MARKETING_TEMPLATE_ALLOWLIST: 'spring_offer:en_US',
  // The utility stage is on too, with the same name allowlisted, to prove the categories never cross.
  SDC_UTILITY_TEMPLATES: 'enabled', SDC_LIVE_UTILITY_TEMPLATES: 'enabled', SDC_UTILITY_TEMPLATE_ALLOWLIST: 'spring_offer:en_US',
};
const ROW = {
  id: 'tpl-m', user_id: 'u', name: 'spring_offer', language: 'en_US', category: 'MARKETING', status: 'APPROVED',
  header_type: null, header_content: null, body_text: 'Hello from the clinic: {{1}} off {{2}}.', footer_text: null, buttons: [],
};
const META_TEMPLATE = { name: 'spring_offer', language: 'en_US', status: 'APPROVED', category: 'MARKETING',
  components: [{ type: 'BODY', text: 'Hello from the clinic: {{1}} off {{2}}.' }] };
const LIVE_WABA = { id: '123', primary_funding_id: '789', phone_numbers: { data: [{ id: '456', account_mode: 'LIVE' }] } };
const OPTED_IN = [{ contact_id: 'ct-1', status: 'opted_in' }];

const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => Response.json({ messages: [{ id: 'wamid.campaign' }] }));
const posts = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/messages'));
const rpcNames = () => admin.rpc.mock.calls.map(([name]) => name);
const graph = (template: Record<string, unknown> = META_TEMPLATE) => {
  fetchMock.mockResolvedValueOnce(Response.json({ data: [template] }));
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
  conversationId: 'cv-1', messageType: 'template', templateName: 'spring_offer', templateLanguage: 'en_US',
  templateParams: ['20%', 'a check-up'], hostedSource: 'campaign', campaignId: CAMPAIGN, clientReference: KEY,
  templateContentHash: templateContentHash(ROW as never), ...overrides,
});

beforeEach(() => {
  templateRow.current = { ...ROW };
  admin.marketing = [...OPTED_IN];
  admin.tables = [];
  admin.rpc.mockReset();
  admin.rpc.mockImplementation(async (name: string) => ({ data: name === 'sdc_reserve_campaign_send' ? ATTEMPT : true, error: null }));
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  for (const [name, value] of Object.entries(live)) vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('9H switches', () => {
  it('runs on hosted development only, in simulation or on the budgeted live sender, never on the unfunded test sender', () => {
    expect(marketingCampaignDeployment(live)).toMatchObject({ enabled: true, execution: 'live', paused: false });
    expect(marketingCampaignDeployment({ ...live, SDC_WHATSAPP_ACCEPTANCE: 'simulation', KAREOPS_SIMULATE_BROADCAST: 'true' })).toMatchObject({ enabled: true, execution: 'simulation' });
    for (const change of [{ SDC_MARKETING_CAMPAIGNS: '' }, { SDC_MARKETING_CAMPAIGNS: 'true' }, { SDC_LIVE_MARKETING_CAMPAIGNS: '' },
      { SDC_WHATSAPP_ACCEPTANCE: 'meta_test_text' }, { SDC_WHATSAPP_ACCEPTANCE: 'simulation' }, { SDC_MARKETING_TEMPLATE_ALLOWLIST: '' },
      { SDC_ENV: 'production' }, { NODE_ENV: 'development' }, { SDC_ENV: '' }]) {
      expect(marketingCampaignDeployment({ ...live, ...change })).toMatchObject({ enabled: false, execution: null });
    }
    expect(marketingCampaignDeployment({ ...live, SDC_ENV: 'production' }).productionBlocked).toBe(true);
    expect(outboundAvailability(account, live).marketingCampaigns).toBe(true);
    expect(outboundAvailability(account, { ...live, SDC_MARKETING_PAUSED: 'true' }).marketingCampaigns).toBe(false);
    expect(senderBudgetFeature('campaign', 'template')).toBe('marketing_template');
    expect(() => hostedSendContext(account, 'text', 'campaign', live)).toThrow(/disabled for hosted acceptance/);
    expect(() => hostedSendContext(account, 'template', 'campaign', { ...live, SDC_LIVE_MARKETING_CAMPAIGNS: '' })).toThrow(/campaign automation is off/);
  });
});

describe('9H live campaign submission', () => {
  it('reserves one unit of the campaign hold at the chokepoint, never the generic budget', async () => {
    graph();
    await expect(send()).resolves.toMatchObject({ whatsappMessageId: 'wamid.campaign' });
    expect(admin.rpc.mock.calls.find(([name]) => name === 'sdc_reserve_campaign_send')?.[1]).toEqual({
      p_phone: '456', p_waba: '123', p_account: account, p_key: KEY, p_campaign: CAMPAIGN,
    });
    expect(rpcNames()).not.toContain('sdc_reserve_sender_budget');
    expect(JSON.parse(String(posts()[0][1]?.body))).toMatchObject({ type: 'template', biz_opaque_callback_data: `sdc8e:${ATTEMPT}`,
      template: { name: 'spring_offer', language: { code: 'en_US' } } });
    expect(admin.rpc.mock.calls.find(([name]) => name === 'sdc_accept_sender_attempt')?.[1]).toMatchObject({ p_id: ATTEMPT, p_message: 'wamid.campaign' });
    expect(admin.tables).toContain('sdc_marketing_consent');
  });

  it.each([
    ['no marketing consent', []],
    ['marketing opt-out', [{ contact_id: 'ct-1', status: 'opted_out' }]],
  ])('%s refuses before Meta or any reservation', async (_label, rows) => {
    admin.marketing = rows;
    await expect(send()).rejects.toMatchObject({ code: 'marketing_consent_required' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it('only the campaign runtime can send a campaign recipient', async () => {
    for (const overrides of [{ campaignId: null }, { hostedSource: 'dental' }, { clientReference: `sdcm:${RECIPIENT}:${CAMPAIGN}` },
      { messageType: 'text', contentText: 'Offer', templateName: null }]) {
      await expect(send(overrides)).rejects.toMatchObject({ code: 'testing_message_not_allowed', status: 403 });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it('a utility template is never a campaign template, and the utility path never sends a marketing one', async () => {
    templateRow.current = { ...ROW, category: 'UTILITY' };
    await expect(send({ templateContentHash: templateContentHash(templateRow.current as never) })).rejects.toMatchObject({ code: 'template_not_allowed' });
    templateRow.current = { ...ROW };
    await expect(send({ hostedSource: 'dental', campaignId: null, clientReference: 'sdc:000000000000000000000001:000000000000000000000002' }))
      .rejects.toMatchObject({ code: 'template_not_allowed' });
    expect(posts()).toHaveLength(0);
    expect(rpcNames()).toEqual([]);
  });

  it('refuses a changed synced row or a changed Meta definition before reserving', async () => {
    await expect(send({ templateContentHash: 'f'.repeat(64) })).rejects.toMatchObject({ code: 'template_changed' });
    await expect(send({ templateContentHash: null })).rejects.toMatchObject({ code: 'template_changed' });
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ ...META_TEMPLATE, category: 'UTILITY' }] }));
    await expect(send()).rejects.toMatchObject({ code: 'template_changed' });
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ ...META_TEMPLATE, components: [{ type: 'BODY', text: 'Changed {{1}} {{2}}' }] }] }));
    await expect(send()).rejects.toMatchObject({ code: 'template_changed' });
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ ...META_TEMPLATE, components: [...META_TEMPLATE.components, { type: 'BUTTONS', buttons: [{ type: 'FLOW', text: 'Open' }] }] }] }));
    await expect(send()).rejects.toMatchObject({ code: 'template_not_allowed' });
    expect(rpcNames()).not.toContain('sdc_reserve_campaign_send');
    expect(posts()).toHaveLength(0);
  });

  it('a refused campaign reservation (hold used up, ceiling changed, campaign not running) sends nothing', async () => {
    admin.rpc.mockImplementation(async () => ({ data: null, error: null }));
    graph();
    await expect(send()).rejects.toMatchObject({ code: 'testing_message_not_allowed' });
    expect(posts()).toHaveLength(0);
  });

  it('refuses a recipient outside the test recipient list', async () => {
    vi.stubEnv('KAREOPS_TEST_RECIPIENTS', '+919800000099');
    await expect(send()).rejects.toMatchObject({ code: expect.stringMatching(/testing_/) });
    expect(posts()).toHaveLength(0);
  });
});

describe('9H simulated campaign submission', () => {
  it('reaches no provider and no budget, and returns a simulated id', async () => {
    vi.stubEnv('SDC_WHATSAPP_ACCEPTANCE', 'simulation');
    vi.stubEnv('KAREOPS_SIMULATE_BROADCAST', 'true');
    const result = await send();
    expect(result.whatsappMessageId).toMatch(/^simulated:/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rpcNames()).toEqual([]);
    admin.marketing = [];
    await expect(send()).rejects.toMatchObject({ code: 'marketing_consent_required' });
  });
});

describe('9H marketing consent', () => {
  const db = () => ({ rpc: admin.rpc }) as unknown as SupabaseClient;
  const evidence = { method: 'written_form' as const, reference: 'FORM-2026-0042', capturedBy: 'front-desk' };

  it('records an opt-in only from an admin or the API with evidence', async () => {
    admin.rpc.mockImplementation(async () => ({ data: [{ status: 'opted_in', applied: true }], error: null }));
    await expect(setMarketingConsent({ accountId: account, contactId: 'ct-1', status: 'opted_in', source: 'admin', evidence }, db()))
      .resolves.toEqual({ status: 'opted_in', applied: true });
    expect(admin.rpc.mock.calls[0]).toEqual(['sdc_set_marketing_consent', expect.objectContaining({
      p_account: account, p_contact: 'ct-1', p_status: 'opted_in', p_source: 'admin', p_method: 'written_form', p_reference: 'FORM-2026-0042', p_captured_by: 'front-desk',
    })]);
    for (const args of [{ source: 'keyword' as const, evidence }, { source: 'whatsapp_stop' as const, evidence }, { source: 'admin' as const, evidence: null },
      { source: 'api' as const, evidence: { ...evidence, reference: 'x' } }]) {
      await expect(setMarketingConsent({ accountId: account, contactId: 'ct-1', status: 'opted_in', ...args }, db())).rejects.toThrow(/explicit marketing consent/);
    }
    expect(admin.rpc).toHaveBeenCalledTimes(1);
  });

  it('a promotions-only keyword opts out of marketing and nothing else; it never throws', async () => {
    expect(parseMarketingOptOut('Stop promotions!')).toBe('STOP PROMOTIONS');
    expect(parseMarketingOptOut('no offers')).toBe('NO OFFERS');
    expect(parseMarketingOptOut('STOP')).toBeNull();
    expect(parseMarketingOptOut('START')).toBeNull();
    expect(parseMarketingOptOut('please stop promotions for my tooth pain')).toBeNull();
    expect(parseMarketingOptOut('Band offers', { KAREOPS_MARKETING_OPT_OUT_KEYWORDS: 'band offers' })).toBe('BAND OFFERS');
    admin.rpc.mockImplementation(async () => ({ data: [{ status: 'opted_out', applied: true }], error: null }));
    await expect(applyMarketingOptOutKeyword({ accountId: account, contactId: 'ct-1', text: 'STOP OFFERS', occurredAt: '2026-12-27T10:00:00Z' }, db())).resolves.toBe(true);
    expect(admin.rpc.mock.calls[0][1]).toMatchObject({ p_status: 'opted_out', p_source: 'keyword', p_method: null, p_actor: 'webhook' });
    admin.rpc.mockImplementation(async () => ({ data: null, error: { code: '42883', message: 'missing' } }));
    await expect(applyMarketingOptOutKeyword({ accountId: account, contactId: 'ct-1', text: 'STOP OFFERS', occurredAt: '2026-12-27T10:00:00Z' }, db())).resolves.toBe(false);
    await expect(applyMarketingOptOutKeyword({ accountId: account, contactId: 'ct-1', text: 'hello', occurredAt: '2026-12-27T10:00:00Z' }, db())).resolves.toBe(false);
  });
});
