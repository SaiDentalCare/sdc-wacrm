// SDC Phase 9H — guarded marketing campaigns: lifecycle, approval binding, audience, consent, budget holds,
// dispatch concurrency, pause/resume/cancel, restart recovery and outcomes. Synthetic fixtures, an
// in-memory database and a mocked send core only: nothing reaches Meta, a database or a provider.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { clinicPolicyOptIn, KareOpsPolicyError } from '@/lib/sdc/policy';
import { fakeSupabase, SDC_DEFAULTS, SDC_UNIQUES, type Row } from '@/lib/sdc/test-support/fake-supabase';
import { templateContentHash } from '@/lib/sdc/utility-templates';
import { SendMessageError, type SendMessageParams } from '@/lib/whatsapp/send-message';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

import {
  approveCampaign, campaignBudget, campaignProgress, cancelCampaign, createCampaign, deleteDraft, editCampaign, loadCampaign,
  pauseCampaign, previewCampaign, resumeCampaign, saveCampaignSettings, scheduleCampaign, startCampaign,
} from './lifecycle';
import { CAMPAIGN_LIMITS, recipientKey, type CampaignRow } from './model';
import { acquireDispatchLease, applyCampaignRecipientStatus, drainCampaigns } from './runtime';

const ACCOUNT = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const USER = 'aaaaaaaa-0000-4000-8000-000000000001';
const c = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const T1 = 'bbbbbbbb-0000-4000-8000-000000000001';
const T_CLINICAL = 'bbbbbbbb-0000-4000-8000-000000000002';
const T_OTHER = 'bbbbbbbb-0000-4000-8000-000000000003';

const SIM: Record<string, string> = {
  SDC_ENV: 'development', NODE_ENV: 'production', SDC_MESSAGING_ENABLED: 'true', SDC_WHATSAPP_ACCEPTANCE: 'simulation',
  KAREOPS_SIMULATE_BROADCAST: 'true', SDC_MARKETING_CAMPAIGNS: 'enabled', SDC_MARKETING_TEMPLATE_ALLOWLIST: 'spring_offer:en_US',
  KAREOPS_TEST_ACCOUNT_ID: ACCOUNT, KAREOPS_TEST_WABA_ID: '123', KAREOPS_TEST_PHONE_NUMBER_ID: '456',
  KAREOPS_PRODUCTION_WABA_ID: '900', KAREOPS_PRODUCTION_PHONE_NUMBER_ID: '901', KAREOPS_TEST_RECIPIENTS: '+919800000001,+919800000003',
};
const LIVE: Record<string, string> = { ...SIM, SDC_WHATSAPP_ACCEPTANCE: 'live_business', KAREOPS_SIMULATE_BROADCAST: '', SDC_LIVE_MARKETING_CAMPAIGNS: 'enabled' };

const TEMPLATE = {
  id: 'tpl-m', user_id: USER, account_id: ACCOUNT, name: 'spring_offer', language: 'en_US', category: 'MARKETING', status: 'APPROVED',
  header_type: null, header_content: null, body_text: 'Hello from the clinic: {{1}} off {{2}}.', footer_text: 'Reply STOP PROMOTIONS to opt out',
  buttons: [{ type: 'QUICK_REPLY', text: 'Stop promotions' }],
};
const VARIABLES = ['20%', 'a check-up this month'];

let tables: Record<string, Row[]>;
let db: SupabaseClient;
let touched: Set<string>;
let rpcCalls: { name: string; args: Record<string, unknown> }[];
let budget: { hold: boolean; usage: Row };
let sends: SendMessageParams[];
let sendImpl: (params: SendMessageParams) => Promise<{ messageId: string; whatsappMessageId: string }>;
const send = vi.fn(async (_db: SupabaseClient, _account: string, params: SendMessageParams) => {
  sends.push(params);
  return sendImpl(params);
});
const sleep = vi.fn(async () => undefined);

function seed() {
  const contact = (n: number, phone: string, account = ACCOUNT) => ({ id: c(n), account_id: account, phone, name: `Synthetic ${n}` });
  const consent = (n: number, status: string, account = ACCOUNT) => ({ account_id: account, contact_id: c(n), status });
  const marketing = (n: number, status: string, account = ACCOUNT) => ({ account_id: account, contact_id: c(n), status, source: status === 'opted_in' ? 'admin' : 'keyword', changed_at: '2026-01-01T00:00:00Z' });
  return {
    contacts: [contact(1, '919800000001'), contact(2, '+91 98000 00001'), contact(3, '919800000003'), contact(4, '919800000003'),
      contact(5, '919800000003'), contact(6, '919800000003'), contact(8, '919811111111'), contact(9, '919800000003'), contact(7, '919800000001', OTHER)],
    conversations: [1, 2, 3, 4, 5, 6, 8, 9].map((n) => ({ id: `cv-${n}`, account_id: ACCOUNT, contact_id: c(n), created_at: '2026-01-01T00:00:00Z' })),
    sdc_contact_consent: [consent(1, 'opted_in'), consent(2, 'opted_in'), consent(3, 'opted_in'), consent(4, 'opted_in'), consent(5, 'opted_out'),
      consent(8, 'opted_in'), consent(9, 'opted_in'), consent(7, 'opted_in', OTHER)],
    sdc_marketing_consent: [marketing(1, 'opted_in'), marketing(2, 'opted_in'), marketing(3, 'opted_out'), marketing(5, 'opted_in'),
      marketing(6, 'opted_in'), marketing(8, 'opted_in'), marketing(9, 'opted_in'), marketing(7, 'opted_in', OTHER)],
    message_templates: [{ ...TEMPLATE }, { ...TEMPLATE, id: 'tpl-o', account_id: OTHER }],
    sdc_account_policies: [{ account_id: ACCOUNT, marketing_enabled: true }, { account_id: OTHER, marketing_enabled: true }],
    tags: [{ id: T1, account_id: ACCOUNT, name: 'Newsletter' }, { id: T_CLINICAL, account_id: ACCOUNT, name: 'Root canal follow-up' },
      { id: T_OTHER, account_id: OTHER, name: 'VIP' }],
    contact_tags: [{ contact_id: c(9), tag_id: T1 }, { contact_id: c(8), tag_id: T1 }],
    sdc_sender_budget_approvals: [{ phone_number_id: '456', account_id: ACCOUNT, rate_card_ref: 'synthetic-rate-card-2026' }],
    sdc_campaign_budget_holds: [], sdc_sender_budget_attempts: [], sdc_send_reservations: [],
    sdc_campaigns: [], sdc_campaign_recipients: [], sdc_campaign_settings: [],
  } as Record<string, Row[]>;
}

beforeEach(() => {
  tables = seed();
  const fake = fakeSupabase(tables, { uniques: SDC_UNIQUES, defaults: SDC_DEFAULTS });
  touched = new Set();
  rpcCalls = [];
  budget = { hold: true, usage: {
    enabled: true, expires_at: '2027-12-31T00:00:00Z', waba_id: '123', features: ['marketing_template'], marketing_ceiling: 1_000_000,
    campaign_limit: 5_000_000, daily_limit: 10_000_000, daily_used: 0, monthly_limit: 20_000_000, monthly_used: 0,
  } };
  const from = fake.db.from.bind(fake.db);
  db = {
    from: (table: string) => { touched.add(table); return from(table); },
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      if (name === 'sdc_sender_budget_usage') return { data: [budget.usage], error: null };
      if (name === 'sdc_reserve_campaign_hold') return { data: budget.hold, error: null };
      if (name === 'sdc_release_campaign_hold') return { data: true, error: null };
      return { data: null, error: { code: '42883', message: 'unknown rpc' } };
    },
  } as unknown as SupabaseClient;
  sends = [];
  let n = 0;
  sendImpl = async () => { n += 1; return { messageId: `msg-${n}`, whatsappMessageId: `wamid.synthetic-${n}` }; };
  send.mockClear();
  sleep.mockClear();
});

const draft = (overrides: Row = {}) => createCampaign(db, ACCOUNT, USER, {
  name: 'Spring check-up offer', template_name: 'spring_offer', template_language: 'en_US', variables: VARIABLES,
  audience: { type: 'all' }, spend_limit_micros: null, ...overrides,
});
async function approve(id: string, env = SIM): Promise<CampaignRow> {
  const preview = await previewCampaign(db, ACCOUNT, id, env);
  expect(preview.blockers).toEqual([]);
  return approveCampaign(db, ACCOUNT, USER, id, {
    revision: preview.revision, template_content_hash: preview.template.content_hash, audience_hash: preview.audience.audience_hash,
    eligible_count: preview.audience.eligible_count, max_spend_micros: preview.spend.max_spend_micros,
  }, env);
}
const drain = (env = SIM, extra: Record<string, unknown> = {}) => drainCampaigns(db, { env, send, sleep, ...extra });
const recipients = (campaignId: string) => tables.sdc_campaign_recipients.filter((row) => row.campaign_id === campaignId);
const sentKeys = () => sends.map((params) => params.clientReference);

describe('audience: explicit marketing consent, deduplication and reasons', () => {
  it('counts eligible and excluded contacts by reason, account-scoped, from consent and contacts only', async () => {
    const campaign = await draft();
    const preview = await previewCampaign(db, ACCOUNT, campaign.id, SIM);
    expect(preview.audience).toMatchObject({ eligible_count: 2, considered: 6 });
    expect(preview.audience.exclusions).toEqual({
      marketing_opted_out: 1, no_marketing_consent: 1, whatsapp_opted_out: 1, no_whatsapp_opt_in: 1, not_test_recipient: 1, duplicate_phone: 1,
    });
    expect(preview.blockers).toEqual([]);
    expect(preview.spend).toMatchObject({ execution: 'simulation', unit_micros: 0, max_spend_micros: 0 });
    expect(preview.template).toMatchObject({ category: 'MARKETING', variables_expected: 2, content_hash: templateContentHash(TEMPLATE as never),
      rendered_body: 'Hello from the clinic: 20% off a check-up this month.' });
    // Never anything clinical: only contacts, tags, consent, campaign and template tables are read.
    const allowed = new Set(['contacts', 'contact_tags', 'tags', 'sdc_marketing_consent', 'sdc_contact_consent', 'sdc_campaign_recipients',
      'sdc_campaigns', 'sdc_campaign_settings', 'message_templates', 'sdc_account_policies']);
    expect([...touched].filter((table) => !allowed.has(table))).toEqual([]);
  });

  it('a WhatsApp opt-in, reminder or service conversation never stands in for marketing consent', async () => {
    // Contacts 1, 2 and 9 keep their WhatsApp opt-in and conversation; only marketing consent is removed.
    tables.sdc_marketing_consent = tables.sdc_marketing_consent.filter((row) => ![c(1), c(2), c(9)].includes(String(row.contact_id)));
    const campaign = await draft();
    const preview = await previewCampaign(db, ACCOUNT, campaign.id, SIM);
    expect(preview.audience.eligible_count).toBe(0);
    expect(preview.blockers.map((b) => b.code)).toContain('audience_empty');
    await expect(approveCampaign(db, ACCOUNT, USER, campaign.id, { revision: 1, template_content_hash: 'x', audience_hash: 'x', eligible_count: 0, max_spend_micros: 0 }, SIM))
      .rejects.toMatchObject({ code: 'audience_empty' });
  });

  it('segments are admin-approved, account-owned and never clinical; membership is rechecked at send', async () => {
    await expect(saveCampaignSettings(db, ACCOUNT, USER, { segment_tag_ids: [T_CLINICAL] })).rejects.toMatchObject({ code: 'segment_tag_clinical' });
    await expect(saveCampaignSettings(db, ACCOUNT, USER, { segment_tag_ids: [T_OTHER] })).rejects.toMatchObject({ code: 'segment_not_found' });
    const unapproved = await draft({ audience: { type: 'tags', tag_ids: [T1] } });
    expect((await previewCampaign(db, ACCOUNT, unapproved.id, SIM)).blockers.map((b) => b.code)).toContain('segment_not_approved');

    await saveCampaignSettings(db, ACCOUNT, USER, { segment_tag_ids: [T1] });
    const campaign = await draft({ audience: { type: 'tags', tag_ids: [T1] } });
    const preview = await previewCampaign(db, ACCOUNT, campaign.id, SIM);
    expect(preview.audience).toMatchObject({ eligible_count: 1, exclusions: { not_test_recipient: 1 } });
    const approved = await approve(campaign.id);
    await startCampaign(db, approved, `user:${USER}`, SIM);
    tables.contact_tags = tables.contact_tags.filter((row) => row.contact_id !== c(9));
    await drain();
    expect(sends).toHaveLength(0);
    expect(recipients(campaign.id)[0]).toMatchObject({ state: 'skipped', reason: 'not_in_segment' });
  });
});

describe('approval binds template content, values, audience snapshot and spend', () => {
  it('approves exactly the reviewed preview and writes one recipient row and request key each', async () => {
    const campaign = await draft();
    const preview = await previewCampaign(db, ACCOUNT, campaign.id, SIM);
    const body = { revision: 1, template_content_hash: preview.template.content_hash, audience_hash: preview.audience.audience_hash, eligible_count: 2, max_spend_micros: 0 };
    for (const change of [{ revision: 2 }, { audience_hash: 'f'.repeat(64) }, { eligible_count: 3 }, { max_spend_micros: 1 }, { template_content_hash: 'e'.repeat(64) }]) {
      await expect(approveCampaign(db, ACCOUNT, USER, campaign.id, { ...body, ...change }, SIM)).rejects.toMatchObject({ code: 'preview_changed' });
    }
    expect(recipients(campaign.id)).toHaveLength(0);
    const approved = await approveCampaign(db, ACCOUNT, USER, campaign.id, body, SIM);
    expect(approved).toMatchObject({ status: 'approved', approved_revision: 1, eligible_count: 2, execution: 'simulation', max_spend_micros: 0, approved_by: USER });
    expect(approved.approval_hash).toMatch(/^[a-f0-9]{64}$/);
    const rows = recipients(campaign.id);
    expect(rows.map((row) => row.contact_id).sort()).toEqual([c(1), c(9)]);
    for (const row of rows) expect(row.request_key).toBe(recipientKey(campaign.id, String(row.id)));
    await expect(approveCampaign(db, ACCOUNT, USER, campaign.id, body, SIM)).rejects.toMatchObject({ code: 'campaign_not_draft' });
  });

  it('any edit of an approved or scheduled campaign clears the approval and its snapshot', async () => {
    const campaign = await draft();
    await approve(campaign.id);
    await scheduleCampaign(db, ACCOUNT, USER, campaign.id, new Date(Date.now() + 3_600_000).toISOString());
    const edited = await editCampaign(db, ACCOUNT, USER, campaign.id, { variables: ['25%', 'a check-up this month'] });
    expect(edited).toMatchObject({ status: 'draft', revision: 2, approval_hash: null, approved_at: null, scheduled_at: null, eligible_count: null });
    expect(recipients(campaign.id)).toHaveLength(0);
    await expect(startCampaign(db, edited, `user:${USER}`, SIM)).rejects.toMatchObject({ code: 'campaign_not_startable' });
    const again = await approve(campaign.id);
    expect(again.approval_hash).not.toBe(null);
    expect(recipients(campaign.id).every((row) => row.revision === 2)).toBe(true);
    await expect(editCampaign(db, ACCOUNT, USER, campaign.id, { template_content_hash: 'a'.repeat(64) })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('a changed value, snapshot or synced template after approval refuses the start', async () => {
    const campaign = await approve((await draft()).id);
    const stored = tables.sdc_campaigns.find((row) => row.id === campaign.id)!;
    stored.variables = ['90%', 'a check-up this month'];
    await expect(startCampaign(db, await loadCampaign(db, ACCOUNT, campaign.id), `user:${USER}`, SIM)).rejects.toMatchObject({ code: 'approval_mismatch' });
    stored.variables = [...VARIABLES];

    tables.sdc_campaign_recipients.push({ ...recipients(campaign.id)[0], id: 'cccccccc-0000-4000-8000-000000000001', contact_id: c(8),
      request_key: recipientKey(campaign.id, 'cccccccc-0000-4000-8000-000000000001') });
    await expect(startCampaign(db, campaign, `user:${USER}`, SIM)).rejects.toMatchObject({ code: 'audience_changed' });
    tables.sdc_campaign_recipients.pop();

    tables.message_templates[0].body_text = 'A different offer: {{1}} off {{2}}.';
    await expect(startCampaign(db, campaign, `user:${USER}`, SIM)).rejects.toMatchObject({ code: 'template_changed' });
    expect((await loadCampaign(db, ACCOUNT, campaign.id)).status).toBe('approved');
  });

  it('a template that changes while running pauses the campaign before any further send', async () => {
    const campaign = await startCampaign(db, await approve((await draft()).id), `user:${USER}`, SIM);
    tables.message_templates[0].footer_text = 'Changed footer';
    const result = await drain();
    expect(result).toMatchObject({ paused: 1, submitted: 0 });
    expect(sends).toHaveLength(0);
    expect(await loadCampaign(db, ACCOUNT, campaign.id)).toMatchObject({ status: 'paused', pause_reason: 'template_changed' });
  });
});

describe('marketing templates fail closed', () => {
  const blockersFor = async (template: Row, variables = VARIABLES) => {
    tables.message_templates[0] = { ...TEMPLATE, ...template };
    const campaign = await draft({ variables });
    return (await previewCampaign(db, ACCOUNT, campaign.id, SIM)).blockers.map((b) => b.code);
  };
  it.each([
    ['a utility template', { category: 'UTILITY' }, 'template_not_allowed'],
    ['an authentication template', { category: 'AUTHENTICATION' }, 'template_not_allowed'],
    ['a template awaiting approval', { status: 'PENDING' }, 'template_not_allowed'],
    ['a media header', { header_type: 'IMAGE' }, 'template_not_allowed'],
    ['a variable header', { header_type: 'TEXT', header_content: 'Hi {{1}}' }, 'template_not_allowed'],
    ['an unsupported button', { buttons: [{ type: 'OTP', text: 'Copy' }] }, 'template_not_allowed'],
    ['an external link button', { buttons: [{ type: 'URL', text: 'Shop', url: 'https://example.com/offer' }] }, 'template_not_allowed'],
  ])('%s', async (_label, template, code) => {
    expect(await blockersFor(template)).toContain(code);
  });

  it('refuses a template outside the marketing allowlist, links in values and the wrong value count', async () => {
    tables.message_templates.push({ ...TEMPLATE, id: 'tpl-x', name: 'other_offer' });
    const campaign = await draft({ template_name: 'other_offer' });
    expect((await previewCampaign(db, ACCOUNT, campaign.id, SIM)).blockers.map((b) => b.code)).toContain('template_not_allowed');
    expect(await blockersFor({}, ['20%', 'see https://example.com'])).toContain('template_params_invalid');
    expect(await blockersFor({}, ['20%'])).toContain('template_params_invalid');
    // The utility allowlist never admits a marketing template, and the marketing allowlist never widens it.
    const missing = await draft({ template_name: 'not_synced' });
    expect((await previewCampaign(db, ACCOUNT, missing.id, SIM)).blockers.map((b) => b.code)).toContain('template_changed');
  });
});

describe('simulated execution end to end', () => {
  it('sends each approved recipient once through the guarded send core and completes', async () => {
    const campaign = await startCampaign(db, await approve((await draft()).id), `user:${USER}`, SIM);
    const result = await drain();
    expect(result).toMatchObject({ dispatched: 2, submitted: 2, completed: 1, unknown: 0 });
    const byKey = (a: { clientReference?: unknown }, b: { clientReference?: unknown }) => String(a.clientReference).localeCompare(String(b.clientReference));
    expect(sends.map((params) => ({ ...params, conversationId: String(params.conversationId).startsWith('cv-') })).sort(byKey)).toEqual(recipients(campaign.id).map((row) => ({
      conversationId: true, messageType: 'template', templateName: 'spring_offer', templateLanguage: 'en_US', templateParams: VARIABLES,
      templateContentHash: templateContentHash(TEMPLATE as never), clientReference: row.request_key, hostedSource: 'campaign', campaignId: campaign.id,
    })).sort(byKey));
    expect(sleep).toHaveBeenCalledWith(CAMPAIGN_LIMITS.sendIntervalMs);
    expect(await loadCampaign(db, ACCOUNT, campaign.id)).toMatchObject({ status: 'completed', end_reason: 'completed' });
    expect(rpcCalls.map((call) => call.name)).toEqual([]);
    expect(await campaignBudget(db, await loadCampaign(db, ACCOUNT, campaign.id))).toMatchObject({ execution: 'simulation', held_micros: 0, reserved_micros: 0 });

    await applyCampaignRecipientStatus(db, ACCOUNT, { wamid: 'wamid.synthetic-1', status: 'read', at: '2026-12-27T10:00:00Z' });
    await applyCampaignRecipientStatus(db, ACCOUNT, { wamid: 'wamid.synthetic-1', status: 'delivered', at: '2026-12-27T10:01:00Z' });
    await applyCampaignRecipientStatus(db, ACCOUNT, { wamid: 'wamid.synthetic-2', status: 'failed', at: '2026-12-27T10:02:00Z' });
    await applyCampaignRecipientStatus(db, OTHER, { wamid: 'wamid.synthetic-2', status: 'read', at: '2026-12-27T10:03:00Z' });
    const progress = await campaignProgress(db, await loadCampaign(db, ACCOUNT, campaign.id));
    expect(progress).toMatchObject({ total: 2, read: 1, failed: 1, delivered: 0, queued: 0, unknown: 0 });

    await drain();
    expect(sends).toHaveLength(2);
  });

  it('a STOP or marketing opt-out after scheduling is honoured at dispatch', async () => {
    const campaign = await approve((await draft()).id);
    await scheduleCampaign(db, ACCOUNT, USER, campaign.id, new Date(Date.now() + 120_000).toISOString());
    tables.sdc_marketing_consent.find((row) => row.contact_id === c(1))!.status = 'opted_out';
    tables.sdc_contact_consent.find((row) => row.contact_id === c(9))!.status = 'opted_out';
    expect(await drain()).toMatchObject({ started: 0 });
    const later = new Date(Date.now() + 180_000);
    const result = await drain(SIM, { now: () => later });
    expect(result).toMatchObject({ started: 1, skipped: 2, submitted: 0, completed: 1 });
    expect(sends).toHaveLength(0);
    expect(recipients(campaign.id).map((row) => row.reason).sort()).toEqual(['marketing_opted_out', 'whatsapp_opted_out']);
  });

  it('the cross-campaign frequency cap excludes recent recipients at approval and again at send', async () => {
    const first = await startCampaign(db, await approve((await draft()).id), `user:${USER}`, SIM);
    const second = await approve((await draft({ name: 'Second offer' })).id).catch(() => null);
    expect(second).not.toBe(null);
    await drain();
    expect(sends).toHaveLength(2);
    await startCampaign(db, second!, `user:${USER}`, SIM);
    await drain();
    expect(sends).toHaveLength(2);
    expect(recipients(second!.id).map((row) => row.reason)).toEqual(['frequency_cap', 'frequency_cap']);
    const third = await draft({ name: 'Third offer' });
    // c2 shares c1's number: the cap covers the number, not only the contact that received it.
    expect((await previewCampaign(db, ACCOUNT, third.id, SIM)).audience).toMatchObject({ eligible_count: 0, exclusions: { frequency_cap: 3 } });
    expect(first.id).not.toBe(second!.id);
  });
});

describe('pause, resume, cancel and switches at dispatch', () => {
  it('pause stops the next send, resume continues without a duplicate, cancel ends queued recipients', async () => {
    tables.contacts.push({ id: c(10), account_id: ACCOUNT, phone: '919800000004', name: 'Synthetic 10' });
    tables.conversations.push({ id: 'cv-10', account_id: ACCOUNT, contact_id: c(10), created_at: '2026-01-01T00:00:00Z' });
    tables.sdc_contact_consent.push({ account_id: ACCOUNT, contact_id: c(10), status: 'opted_in' });
    tables.sdc_marketing_consent.push({ account_id: ACCOUNT, contact_id: c(10), status: 'opted_in', source: 'admin', changed_at: '2026-01-01T00:00:00Z' });
    const env = { ...SIM, KAREOPS_TEST_RECIPIENTS: '+919800000001,+919800000003,+919800000004' };
    const campaign = await startCampaign(db, await approve((await draft()).id, env), `user:${USER}`, env);
    sendImpl = async () => { await pauseCampaign(db, ACCOUNT, USER, campaign.id); return { messageId: 'msg-1', whatsappMessageId: 'wamid.p1' }; };
    await drain(env);
    expect(sends).toHaveLength(1);
    expect(await loadCampaign(db, ACCOUNT, campaign.id)).toMatchObject({ status: 'paused', pause_reason: 'operator' });
    expect(recipients(campaign.id).filter((row) => row.state === 'queued')).toHaveLength(2);
    await drain(env);
    expect(sends).toHaveLength(1);

    let n = 1;
    sendImpl = async () => { n += 1; return { messageId: `msg-${n}`, whatsappMessageId: `wamid.p${n}` }; };
    await resumeCampaign(db, ACCOUNT, USER, campaign.id, env);
    sendImpl = async () => {
      n += 1;
      if (n === 2) await cancelCampaign(db, ACCOUNT, USER, campaign.id);
      return { messageId: `msg-${n}`, whatsappMessageId: `wamid.p${n}` };
    };
    await drain(env);
    expect(new Set(sentKeys()).size).toBe(sentKeys().length);
    expect(sends).toHaveLength(2);
    expect(recipients(campaign.id).map((row) => row.state).sort()).toEqual(['cancelled', 'submitted', 'submitted']);
    expect((await loadCampaign(db, ACCOUNT, campaign.id)).status).toBe('cancelled');
    await drain(env);
    expect(sends).toHaveLength(2);
    await expect(resumeCampaign(db, ACCOUNT, USER, campaign.id, env)).rejects.toMatchObject({ code: 'campaign_not_paused' });
  });

  it.each([
    ['deployment switch off', { SDC_MARKETING_CAMPAIGNS: '' }],
    ['deployment emergency pause', { SDC_MARKETING_PAUSED: 'true' }],
    ['production', { SDC_ENV: 'production' }],
    ['local development', { NODE_ENV: 'development' }],
    ['no allowlist', { SDC_MARKETING_TEMPLATE_ALLOWLIST: '' }],
  ])('%s: nothing dispatches', async (_label, change) => {
    await startCampaign(db, await approve((await draft()).id), `user:${USER}`, SIM);
    expect(await drain({ ...SIM, ...change })).toMatchObject({ disabled: true });
    expect(sends).toHaveLength(0);
  });

  it('a changed campaign stage, clinic opt-in or account pause stops dispatch', async () => {
    const campaign = await startCampaign(db, await approve((await draft()).id), `user:${USER}`, SIM);
    expect(await drain(LIVE)).toMatchObject({ paused: 1 });
    expect(await loadCampaign(db, ACCOUNT, campaign.id)).toMatchObject({ status: 'paused', pause_reason: 'execution_mode_changed' });

    await resumeCampaign(db, ACCOUNT, USER, campaign.id, SIM);
    tables.sdc_account_policies[0].marketing_enabled = null;
    await drain();
    expect(await loadCampaign(db, ACCOUNT, campaign.id)).toMatchObject({ status: 'paused', pause_reason: 'marketing_disabled' });
    await expect(resumeCampaign(db, ACCOUNT, USER, campaign.id, SIM)).rejects.toMatchObject({ code: 'marketing_disabled' });

    tables.sdc_account_policies[0].marketing_enabled = true;
    await resumeCampaign(db, ACCOUNT, USER, campaign.id, SIM);
    await saveCampaignSettings(db, ACCOUNT, USER, { paused: true });
    await drain();
    expect(sends).toHaveLength(0);
    expect((await loadCampaign(db, ACCOUNT, campaign.id)).status).toBe('running');
    await saveCampaignSettings(db, ACCOUNT, USER, { paused: false });
    await drain();
    expect(sends).toHaveLength(2);
  });

  it('the clinic opt-in is the explicit row only, never the deployment default', async () => {
    expect(await clinicPolicyOptIn(db, ACCOUNT, 'marketingEnabled')).toBe(true);
    tables.sdc_account_policies[0].marketing_enabled = null;
    expect(await clinicPolicyOptIn(db, ACCOUNT, 'marketingEnabled')).toBe(false);
    tables.sdc_account_policies = [];
    expect(await clinicPolicyOptIn(db, ACCOUNT, 'marketingEnabled')).toBe(false);
  });
});

describe('concurrency, restart recovery and outcomes', () => {
  it('overlapping passes send each recipient exactly once (account dispatch lease and fenced claims)', async () => {
    const campaign = await startCampaign(db, await approve((await draft()).id), `user:${USER}`, SIM);
    const results = await Promise.all([drain(), drain(), drain()]);
    expect(sends).toHaveLength(2);
    expect(new Set(sentKeys())).toEqual(new Set(recipients(campaign.id).map((row) => row.request_key)));
    expect(results.reduce((sum, r) => sum + ('busy' in r ? r.busy : 0), 0)).toBeGreaterThanOrEqual(1);
    expect(await acquireDispatchLease(db, ACCOUNT, 'probe', new Date())).not.toBe(null);
  });

  it('recovers expired claims from their reservation and never resends an uncertain one', async () => {
    tables.contacts.push(...[10, 11].map((n) => ({ id: c(n), account_id: ACCOUNT, phone: `91980000001${n - 10}`, name: `Synthetic ${n}` })));
    for (const n of [10, 11]) {
      tables.conversations.push({ id: `cv-${n}`, account_id: ACCOUNT, contact_id: c(n), created_at: '2026-01-01T00:00:00Z' });
      tables.sdc_contact_consent.push({ account_id: ACCOUNT, contact_id: c(n), status: 'opted_in' });
      tables.sdc_marketing_consent.push({ account_id: ACCOUNT, contact_id: c(n), status: 'opted_in', source: 'admin', changed_at: '2026-01-01T00:00:00Z' });
    }
    const env = { ...SIM, KAREOPS_TEST_RECIPIENTS: '+919800000001,+919800000003,+919800000010,+919800000011' };
    const campaign = await startCampaign(db, await approve((await draft()).id, env), `user:${USER}`, env);
    const rows = recipients(campaign.id).sort((a, b) => String(a.contact_id).localeCompare(String(b.contact_id)));
    expect(rows).toHaveLength(4);
    const past = new Date(Date.now() - 600_000).toISOString();
    const reservation = (row: Row, status: string, extra: Row = {}) => tables.sdc_send_reservations.push({
      id: `res-${row.id}`, account_id: ACCOUNT, idempotency_key: row.request_key, request_hash: 'h', status, attempt_count: 1,
      lease_expires_at: status === 'sending' ? past : null, conversation_id: null, contact_id: null, message_id: null, whatsapp_message_id: null,
      contact_created: false, error_code: null, error_status: null, error_message: null, ...extra,
    });
    for (const row of rows) Object.assign(row, { state: 'sending', fence: 1, lease_owner: 'crashed', lease_expires_at: past, claimed_at: past });
    // The crashed pass had: sent (0), started a send (1), recorded a definite failure (2), not reached Meta (3).
    reservation(rows[0], 'sent', { message_id: 'msg-old', whatsapp_message_id: 'wamid.old' });
    reservation(rows[1], 'sending');
    reservation(rows[2], 'failed', { error_code: 'meta_error' });
    for (const row of tables.sdc_send_reservations) {
      const recipient = rows.find((r) => r.request_key === row.idempotency_key)!;
      row.request_hash = (await import('@/lib/sdc/idempotency')).hashMaterial({ kind: 'campaign_recipient', campaign: campaign.id, recipient: recipient.id, approval: campaign.approval_hash });
    }
    const result = await drain(env);
    expect(result).toMatchObject({ submitted: 3, unknown: 1, dispatched: 2, completed: 1 });
    expect(sentKeys().sort()).toEqual([rows[2].request_key, rows[3].request_key].sort());
    expect(rows.map((row) => row.state)).toEqual(['submitted', 'unknown', 'submitted', 'submitted']);
    expect(rows[0].whatsapp_message_id).toBe('wamid.old');
    await drain(env);
    expect(sends).toHaveLength(2);
  });

  it('an interrupted send is unknown and never retried; a Meta rejection is a definite failure', async () => {
    let n = 0;
    sendImpl = async () => {
      n += 1;
      if (n === 1) throw new Error('socket hang up');
      throw new SendMessageError('meta_error', 'rejected', 400, { cause: new MetaApiError('Invalid parameter', { httpStatus: 400, code: 100 }) });
    };
    const campaign = await startCampaign(db, await approve((await draft()).id), `user:${USER}`, SIM);
    expect(await drain()).toMatchObject({ unknown: 1, failed: 1, completed: 1 });
    expect(recipients(campaign.id).map((row) => [row.state, row.reason]).sort()).toEqual([['failed', 'meta_rejected'], ['unknown', 'outcome_unknown']]);
    await drain();
    expect(sends).toHaveLength(2);
  });

  it('a refused gate at the send core (template, budget) requeues the recipient and pauses, then sends once after resume', async () => {
    const campaign = await startCampaign(db, await approve((await draft()).id), `user:${USER}`, SIM);
    sendImpl = async () => { throw new KareOpsPolicyError('testing_message_not_allowed', 'The sender budget refused this submission.'); };
    expect(await drain()).toMatchObject({ paused: 1, submitted: 0 });
    expect(await loadCampaign(db, ACCOUNT, campaign.id)).toMatchObject({ status: 'paused', pause_reason: 'send_refused' });
    expect(recipients(campaign.id).every((row) => row.state === 'queued')).toBe(true);
    let n = 0;
    sendImpl = async () => { n += 1; return { messageId: `msg-${n}`, whatsappMessageId: `wamid.r${n}` }; };
    await resumeCampaign(db, ACCOUNT, USER, campaign.id, SIM);
    await drain();
    expect(sends).toHaveLength(3);
    expect(new Set(sentKeys().slice(1)).size).toBe(2);
    expect(recipients(campaign.id).every((row) => row.state === 'submitted')).toBe(true);
  });
});

describe('live spending controls', () => {
  it('prices from the operator ceiling, holds the maximum spend at start and releases it at the end', async () => {
    const campaign = await draft({ spend_limit_micros: 5_000_000 });
    const preview = await previewCampaign(db, ACCOUNT, campaign.id, LIVE);
    expect(preview.spend).toMatchObject({ execution: 'live', unit_micros: 1_000_000, max_spend_micros: 2_000_000, campaign_limit_micros: 5_000_000, rate_card_ref: 'synthetic-rate-card-2026' });
    const approved = await approve(campaign.id, LIVE);
    expect(approved).toMatchObject({ execution: 'live', unit_micros: 1_000_000, max_spend_micros: 2_000_000, sender_phone_number_id: '456' });

    budget.hold = false;
    await expect(startCampaign(db, approved, `user:${USER}`, LIVE)).rejects.toMatchObject({ code: 'budget_refused' });
    expect((await loadCampaign(db, ACCOUNT, campaign.id)).status).toBe('approved');
    budget.hold = true;
    await startCampaign(db, approved, `user:${USER}`, LIVE);
    expect(rpcCalls.filter((call) => call.name === 'sdc_reserve_campaign_hold').at(-1)?.args).toEqual({
      p_phone: '456', p_waba: '123', p_account: ACCOUNT, p_campaign: campaign.id, p_micros: 2_000_000, p_unit: 1_000_000,
    });
    await drain(LIVE);
    expect(sends).toHaveLength(2);
    expect(rpcCalls.filter((call) => call.name === 'sdc_release_campaign_hold').map((call) => call.args)).toEqual([
      { p_campaign: campaign.id, p_account: ACCOUNT, p_reason: 'completed' },
    ]);
  });

  it('refuses a campaign above its own limit or the per-campaign maximum; cancellation releases the hold', async () => {
    const limited = await draft({ spend_limit_micros: 1_500_000 });
    expect((await previewCampaign(db, ACCOUNT, limited.id, LIVE)).blockers.map((b) => b.code)).toContain('spend_limit_exceeded');
    budget.usage = { ...budget.usage, campaign_limit: 1_000_000 };
    expect((await previewCampaign(db, ACCOUNT, limited.id, LIVE)).blockers.map((b) => b.code)).toContain('campaign_limit_exceeded');
    budget.usage = { ...budget.usage, campaign_limit: 5_000_000, features: ['utility_template'] };
    expect((await previewCampaign(db, ACCOUNT, limited.id, LIVE)).blockers.map((b) => b.code)).toContain('marketing_pricing_not_approved');
    budget.usage = { ...budget.usage, features: ['marketing_template'] };

    const campaign = await startCampaign(db, await approve((await draft()).id, LIVE), `user:${USER}`, LIVE);
    await cancelCampaign(db, ACCOUNT, USER, campaign.id);
    expect(rpcCalls.filter((call) => call.name === 'sdc_release_campaign_hold').map((call) => call.args.p_reason)).toEqual(['cancelled']);
    expect(recipients(campaign.id).every((row) => row.state === 'cancelled')).toBe(true);
    await drain(LIVE);
    expect(sends).toHaveLength(0);
  });

  it('shows held, reserved, settled and remaining budget from the hold and its attempts', async () => {
    const campaign = await startCampaign(db, await approve((await draft()).id, LIVE), `user:${USER}`, LIVE);
    tables.sdc_campaign_budget_holds.push({ campaign_id: campaign.id, account_id: ACCOUNT, held_micros: 2_000_000, released_at: null, release_reason: null });
    tables.sdc_sender_budget_attempts.push(
      { campaign_id: campaign.id, account_id: ACCOUNT, reserved_micros: 1_000_000, settled_micros: 650_000, released_at: null, accepted_at: 'x', delivered_at: 'x' },
      { campaign_id: campaign.id, account_id: ACCOUNT, reserved_micros: 1_000_000, settled_micros: null, released_at: null, accepted_at: null, delivered_at: null },
      { campaign_id: campaign.id, account_id: ACCOUNT, reserved_micros: 1_000_000, settled_micros: null, released_at: 'x', accepted_at: null, delivered_at: null },
    );
    expect(await campaignBudget(db, campaign)).toMatchObject({
      execution: 'live', max_spend_micros: 2_000_000, held_micros: 2_000_000, hold_active: true, reserved_micros: 1_000_000,
      settled_micros: 650_000, remaining_micros: 0, unconfirmed_attempts: 1,
    });
  });
});

describe('account isolation', () => {
  it('another account cannot read, change or run a campaign, and never contributes recipients', async () => {
    const campaign = await approve((await draft()).id);
    for (const attempt of [
      () => loadCampaign(db, OTHER, campaign.id),
      () => previewCampaign(db, OTHER, campaign.id, SIM),
      () => editCampaign(db, OTHER, USER, campaign.id, { name: 'x' }),
      () => scheduleCampaign(db, OTHER, USER, campaign.id, new Date(Date.now() + 3_600_000).toISOString()),
      () => pauseCampaign(db, OTHER, USER, campaign.id),
      () => cancelCampaign(db, OTHER, USER, campaign.id),
      () => deleteDraft(db, OTHER, campaign.id),
    ]) await expect(attempt()).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await startCampaign(db, campaign, `user:${USER}`, SIM);
    expect(await drain(SIM, { accountId: OTHER })).toMatchObject({ dispatched: 0 });
    expect(sends).toHaveLength(0);
    expect(recipients(campaign.id).some((row) => row.contact_id === c(7))).toBe(false);
    await drain();
    expect(sends.every((params) => params.campaignId === campaign.id)).toBe(true);
  });
});
