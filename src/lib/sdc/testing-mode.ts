// ============================================================
// KareOps Connect (SDC) — manual testing mode.
//
// A deployment switch, read from the server environment only, for testing
// the inbox with a borrowed (KareOps) WhatsApp sender before the clinic's
// own Meta account is ready. No route, account admin or request can turn
// it off; changing it needs a redeploy.
//
//   KAREOPS_MANUAL_TESTING=on            enable (on | true | 1)
//   KAREOPS_TEST_RECIPIENTS=+9198…,+9177… the only numbers that may receive
//
// While on:
//   - every POST to Meta's /messages endpoint must be a text, utility
//     template or reaction addressed by phone to an allowlisted number
//     (read receipts and typing indicators carry no recipient and pass);
//   - automations, flows, AI auto-replies and their cron drains do not run;
//   - the feature policy resolves to RESTRICTED (no marketing, broadcasts,
//     outbound media or external AI) whatever the account row says;
//   - templates must be synced, APPROVED and in the UTILITY category.
// Inbound messages, statuses, consent keywords and the inbox are untouched.
//
// Independently of this mode, automations, flows, AI auto-replies and their
// crons stay off unless KAREOPS_AUTOMATED_MESSAGING=enabled (see below).
// ============================================================

import { KareOpsPolicyError } from './policy';
import { isHostedDevelopment } from './environment';
import { utilityTemplateDelivery } from './utility-templates';
import { marketingCampaignDeployment } from './marketing-templates';
import type { SupabaseClient } from '@supabase/supabase-js';

export interface ManualTestingMode {
  enabled: boolean;
  /** Allowlisted recipients as bare digits (country code included). */
  recipients: ReadonlySet<string>;
}

const ON = new Set(['on', 'true', '1', 'yes']);
const PHONE_DIGITS = /^[1-9]\d{7,14}$/;

function outboundRestriction(env: Record<string, string | undefined>): string | null {
  if (!env.SDC_ENV) return null;
  if (env.SDC_ENV === 'production') {
    return 'WhatsApp is inbound-only on this deployment pending verification of no-charge outbound sending.';
  }
  if (!ON.has(String(env.SDC_MESSAGING_ENABLED ?? '').trim().toLowerCase())) {
    return 'Outbound messaging is disabled on this deployment.';
  }
  const hostedMode = hostedAcceptanceMode(env);
  if (isHostedDevelopment(env) && (!hostedMode || !testSender(env) ||
      (hostedMode === 'meta_test_text' && env.KAREOPS_TEST_NO_FUNDING_VERIFIED !== 'true'))) {
    return 'Hosted sending requires the explicit Meta test sender and acceptance configuration.';
  }
  if (hostedMode === 'live_business' && !hasSeparateLiveSender(env)) {
    return 'Controlled live acceptance requires a development WABA and sender distinct from the configured production IDs.';
  }
  return null;
}

type Environment = Record<string, string | undefined>;
/**
 * `welcome` and `reminder` are Dental automation (SDC 9C/9D); `workflow` is a published Connect workflow (9E);
 * `flow` is an in-window WhatsApp Flow message (9F); `campaign` is one recipient of an approved marketing campaign
 * (9H). Each is behind its own deployment switch.
 */
export type HostedSendSource = 'inbox' | 'dental' | 'welcome' | 'reminder' | 'workflow' | 'flow' | 'campaign';
const HOSTED_SOURCES: ReadonlySet<string> = new Set(['inbox', 'dental', 'welcome', 'reminder', 'workflow', 'flow', 'campaign']);
export type HostedAcceptanceMode = 'simulation' | 'meta_test_text' | 'live_business';
export type HostedTestSender = { accountId: string; wabaId: string; phoneNumberId: string };
export type HostedManualSender = HostedTestSender & {
  source: HostedSendSource; mode: HostedAcceptanceMode; requestKey?: string;
  /** SDC 9B.1: `name:language` approved by the pre-submission Meta revalidation for this request only. */
  verifiedTemplate?: string;
  /** SDC 9H: the running campaign whose budget hold a `campaign` submission reserves from. */
  campaignId?: string;
};
const switchOn = (value: string | undefined) => String(value ?? '').trim().toLowerCase() === 'enabled';

/**
 * SDC 9C: SDC_WELCOME_AUTOMATION=enabled lets Dental's automated in-window welcome text use the hosted
 * acceptance sender (any acceptance stage). Hosted development only; independent of every other switch.
 */
export function hostedWelcomeAutomation(env: Environment = process.env): boolean {
  return Boolean(hostedAcceptanceMode(env)) && switchOn(env.SDC_WELCOME_AUTOMATION);
}

/**
 * SDC 9D: SDC_REMINDER_AUTOMATION=enabled lets Dental's scheduled appointment reminders send allowlisted
 * utility templates (or simulated templates in simulation). Hosted development only.
 */
export function hostedReminderAutomation(env: Environment = process.env): boolean {
  return Boolean(hostedAcceptanceMode(env)) && switchOn(env.SDC_REMINDER_AUTOMATION);
}
/**
 * SDC 9E: SDC_WORKFLOW_AUTOMATION=enabled runs published Connect workflows (hosted development only). In the
 * simulation stage their messages are simulated only with KAREOPS_SIMULATE_AUTOMATION=true.
 */
export function hostedWorkflowAutomation(env: Environment = process.env): boolean {
  return Boolean(hostedAcceptanceMode(env)) && switchOn(env.SDC_WORKFLOW_AUTOMATION);
}

/** SDC 9F: SDC_META_FLOWS=enabled allows in-window WhatsApp Flow messages and their responses (hosted development only). */
export function hostedMetaFlows(env: Environment = process.env): boolean {
  return Boolean(hostedAcceptanceMode(env)) && switchOn(env.SDC_META_FLOWS);
}

export const ACCEPTANCE_SCENARIOS = {
  automation: 'KAREOPS_SIMULATE_AUTOMATION',
  internal_flow: 'KAREOPS_SIMULATE_INTERNAL_FLOWS',
  scheduled: 'KAREOPS_SIMULATE_SCHEDULED',
  status: 'KAREOPS_SIMULATE_STATUS',
  broadcast: 'KAREOPS_SIMULATE_BROADCAST',
} as const;
const HOSTED_MEDIA_TYPES = new Set(['image', 'video', 'document', 'audio']);
const META_ID = /^[1-9][0-9]{0,39}$/;

function hasSeparateLiveSender(env: Environment): boolean {
  const { KAREOPS_PRODUCTION_WABA_ID: productionWaba, KAREOPS_PRODUCTION_PHONE_NUMBER_ID: productionPhone } = env;
  return Boolean(productionWaba && META_ID.test(productionWaba) && productionWaba !== env.KAREOPS_TEST_WABA_ID &&
    productionPhone && META_ID.test(productionPhone) && productionPhone !== env.KAREOPS_TEST_PHONE_NUMBER_ID);
}

export function hostedAcceptanceMode(env: Environment = process.env): HostedAcceptanceMode | null {
  const mode = env.SDC_WHATSAPP_ACCEPTANCE;
  return isHostedDevelopment(env) && (mode === 'simulation' || mode === 'meta_test_text' || mode === 'live_business') ? mode : null;
}

function testSender(env: Environment): HostedTestSender | null {
  const { KAREOPS_TEST_ACCOUNT_ID: accountId, KAREOPS_TEST_WABA_ID: wabaId, KAREOPS_TEST_PHONE_NUMBER_ID: phoneNumberId } = env;
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if (!accountId || !uuid.test(accountId) || !wabaId || !META_ID.test(wabaId) ||
      !phoneNumberId || !META_ID.test(phoneNumberId)) return null;
  return { accountId, wabaId, phoneNumberId };
}

/** SDC 9B.2: the controlled live sender of this account, for read-only cost evidence; null otherwise. */
export function liveBudgetSender(accountId: string, env: Environment = process.env): HostedTestSender | null {
  const sender = hostedAcceptanceMode(env) === 'live_business' ? testSender(env) : null;
  return sender && sender.accountId === accountId ? sender : null;
}

function campaignStageOpen(env: Environment, acceptanceMode: HostedAcceptanceMode | null): boolean {
  const deployment = marketingCampaignDeployment(env);
  return deployment.enabled && !deployment.paused &&
    ((deployment.execution === 'simulation' && acceptanceMode === 'simulation') || (deployment.execution === 'live' && acceptanceMode === 'live_business'));
}

export function outboundAvailability(accountId: string, env: Environment = process.env) {
  const mode = manualTestingMode(env);
  const sandbox = isHostedDevelopment(env);
  const acceptanceMode = hostedAcceptanceMode(env);
  const sender = sandbox ? testSender(env) : null;
  const reason = outboundRestriction(env)
    ?? (sandbox && sender?.accountId !== accountId ? 'This account is outside the hosted WhatsApp acceptance scope.' : null)
    ?? (mode.enabled && mode.recipients.size === 0 ? 'No approved WhatsApp test recipients are configured.' : null);
  const delivery = utilityTemplateDelivery(env);
  const utility = !reason && delivery.enabled;
  const templateSimulation = !reason && acceptanceMode === 'simulation' && env.KAREOPS_SIMULATE_TEMPLATES === 'true';
  return { deployment: env.SDC_ENV ?? null, enabled: !reason, reason, testSenderOnly: acceptanceMode === 'meta_test_text', acceptanceMode,
    simulatedWindowOpen: acceptanceMode === 'simulation' && env.KAREOPS_SIMULATION_WINDOW === 'open',
    templateSimulation,
    // SDC 9B.1/9B.2: staff-confirmed utility templates on the unfunded test sender, or budgeted on the live sender.
    utilityTemplates: utility,
    liveUtilityTemplates: utility && delivery.live,
    utilityTemplateAllowlist: utility ? [...delivery.allowlist] : [],
    welcomeAutomation: !reason && hostedWelcomeAutomation(env),
    reminderTemplates: !reason && hostedReminderAutomation(env) && (utility || templateSimulation),
    // SDC 9E/9F: workflow messages and Flow messages. Simulation needs its own scenario flag.
    workflowAutomation: !reason && hostedWorkflowAutomation(env) &&
      (acceptanceMode !== 'simulation' || env.KAREOPS_SIMULATE_AUTOMATION === 'true'),
    workflowTemplates: !reason && hostedWorkflowAutomation(env) && (utility || (templateSimulation && env.KAREOPS_SIMULATE_AUTOMATION === 'true')),
    metaFlows: !reason && hostedMetaFlows(env),
    // SDC 9H: approved marketing campaigns (simulation or the budgeted live sender), unless paused deployment-wide.
    marketingCampaigns: !reason && campaignStageOpen(env, acceptanceMode),
    reactionSimulation: !reason && acceptanceMode === 'simulation' && env.KAREOPS_SIMULATE_REACTIONS === 'true',
    aiDraftSimulation: !reason && acceptanceMode === 'simulation' && env.KAREOPS_SIMULATE_AI_DRAFTS === 'true',
    scenarios: !reason && acceptanceMode === 'simulation'
      ? Object.entries(ACCEPTANCE_SCENARIOS).filter(([, flag]) => env[flag] === 'true').map(([name]) => name)
      : [],
    mediaEnabled: !reason && sandbox && env.KAREOPS_TEST_MEDIA_ENABLED === 'true' };
}

/** Read-only readiness hint. Meta verification is repeated at the actual submission. */
export async function accountOutboundAvailability(db: SupabaseClient, accountId: string) {
  const availability = outboundAvailability(accountId);
  if (!availability.enabled || !availability.acceptanceMode || availability.acceptanceMode === 'simulation') return availability;
  const sender = testSender(process.env);
  const { data, error } = await db.from('whatsapp_config').select('waba_id,phone_number_id').eq('account_id', accountId).maybeSingle();
  if (!error && sender && data?.waba_id === sender.wabaId && data?.phone_number_id === sender.phoneNumberId) {
    if (availability.acceptanceMode !== 'live_business') return availability;
    const { readLiveSenderBudget } = await import('./sender-budget');
    const budget = await readLiveSenderBudget(sender.phoneNumberId, accountId);
    const approved = Boolean(budget && budget.waba_id === sender.wabaId && budget.enabled === true &&
      Date.parse(budget.expires_at) > Date.now() && Array.isArray(budget.features));
    // A feature is ready only with its approval and room for one more submission at its ceiling (sdc_007).
    const ready = (feature: string, ceiling: unknown) => approved && budget.features.includes(feature) &&
      typeof ceiling === 'number' && ceiling > 0 &&
      budget.daily_used + ceiling <= budget.daily_limit && budget.monthly_used + ceiling <= budget.monthly_limit;
    if (ready('manual_text', budget?.service_ceiling)) {
      return { ...availability, budget,
        mediaEnabled: availability.mediaEnabled && ready('manual_media', budget.service_ceiling),
        utilityTemplates: availability.utilityTemplates && ready('utility_template', budget.template_ceiling),
        liveUtilityTemplates: availability.liveUtilityTemplates && ready('utility_template', budget.template_ceiling),
        welcomeAutomation: availability.welcomeAutomation && ready('welcome', budget.service_ceiling),
        reminderTemplates: availability.reminderTemplates && ready('reminder', budget.template_ceiling),
        workflowAutomation: availability.workflowAutomation && ready('automation', budget.service_ceiling),
        workflowTemplates: availability.workflowTemplates && ready('automation_template', budget.template_ceiling),
        metaFlows: availability.metaFlows && ready('meta_flow', budget.service_ceiling),
        marketingCampaigns: availability.marketingCampaigns && ready('marketing_template', budget.marketing_ceiling) };
    }
    return { ...availability, enabled: false, mediaEnabled: false, utilityTemplates: false, liveUtilityTemplates: false,
      welcomeAutomation: false, reminderTemplates: false, workflowAutomation: false, workflowTemplates: false, metaFlows: false,
      marketingCampaigns: false, reason: 'The live sender approval or daily/monthly budget is unavailable.', budget };
  }
  return { ...availability, enabled: false, mediaEnabled: false, utilityTemplates: false, liveUtilityTemplates: false,
    welcomeAutomation: false, reminderTemplates: false, workflowAutomation: false, workflowTemplates: false, metaFlows: false,
    marketingCampaigns: false, reason: 'The approved Meta test sender is not configured for this account.' };
}

/**
 * Only the authenticated inbox and the scoped Dental API may request a hosted send. Dental automation
 * (welcome text, reminder templates) is refused unless its own deployment switch is on.
 */
export function hostedSendContext(accountId: string, messageType: string, source?: HostedSendSource, env: Environment = process.env): HostedManualSender | null {
  if (!isHostedDevelopment(env)) return null;
  const availability = outboundAvailability(accountId, env);
  const sender = testSender(env);
  if (!availability.enabled || !sender || !source || !HOSTED_SOURCES.has(source)) {
    throw new KareOpsPolicyError('testing_message_not_allowed', availability.reason ?? 'Hosted acceptance allows only manual requests from the inbox or Dental.');
  }
  if ((source === 'welcome' && !availability.welcomeAutomation) || (source === 'reminder' && !availability.reminderTemplates) ||
      (source === 'workflow' && !availability.workflowAutomation) || (source === 'flow' && !availability.metaFlows) ||
      (source === 'campaign' && !availability.marketingCampaigns)) {
    throw new KareOpsPolicyError('testing_message_not_allowed', `Hosted ${source} automation is off on this deployment. Nothing was sent.`);
  }
  const supported = source === 'welcome' ? messageType === 'text'
    : source === 'reminder' ? messageType === 'template'
    : source === 'workflow' ? messageType === 'text' || (messageType === 'template' && availability.workflowTemplates)
    : source === 'flow' ? messageType === 'interactive'
    : source === 'campaign' ? messageType === 'template'
    : messageType === 'text' || (availability.utilityTemplates && messageType === 'template') || (source === 'inbox' && (
    (availability.mediaEnabled && HOSTED_MEDIA_TYPES.has(messageType)) ||
    (availability.templateSimulation && messageType === 'template') ||
    (availability.reactionSimulation && messageType === 'reaction')
  ));
  if (!supported) {
    throw new KareOpsPolicyError('testing_message_not_allowed', 'This message type is disabled for hosted acceptance. Only the approved test text, inbox media or utility template stage can send.');
  }
  if (!availability.acceptanceMode) throw new KareOpsPolicyError('testing_message_not_allowed', 'Hosted WhatsApp acceptance is off.');
  return { ...sender, source, mode: availability.acceptanceMode };
}

export function assertSimulatedTemplate(
  template: { name?: string; language?: string | null; category?: string; status?: string; header_type?: string | null } | null,
  env: Environment = process.env,
): void {
  const category = template?.category?.toLowerCase() ?? '';
  const approved = String(env.KAREOPS_SIMULATION_TEMPLATES ?? '').split(',').map(entry => entry.trim());
  if (!template?.name || !template.language || template.status?.toUpperCase() !== 'APPROVED' ||
      (category !== 'utility' && category !== 'marketing') ||
      (template.header_type && template.header_type !== 'text') ||
      !approved.includes(`${category}:${template.name}:${template.language}`)) {
    throw new KareOpsPolicyError('testing_template_not_allowed', 'This synced template, language and category is outside the simulation allowlist.');
  }
}

/** A stale UI or Dental deployment may never silently move a test into live delivery. */
export function assertHostedRequestMode(context: HostedManualSender | null, requested: unknown): void {
  if (!context || requested === context.mode || (context.mode === 'meta_test_text' && requested == null)) return;
  throw new KareOpsPolicyError('testing_message_not_allowed', 'The acceptance mode changed. Refresh and prepare this message again.');
}

export function acceptanceSimulationEnabled(accountId: string, flag: string, env: Environment = process.env): boolean {
  const outbound = outboundAvailability(accountId, env);
  return outbound.enabled && outbound.acceptanceMode === 'simulation' && env[flag] === 'true';
}

/** Digits of an E.164-ish number, or null when it cannot be one. */
export function testPhoneDigits(value: string): string | null {
  const digits = String(value ?? '').trim().replace(/[\s()+-]/g, '');
  return PHONE_DIGITS.test(digits) ? digits : null;
}

export function manualTestingMode(env: Record<string, string | undefined> = process.env): ManualTestingMode {
  const enabled = Boolean(env.SDC_ENV) || ON.has(String(env.KAREOPS_MANUAL_TESTING ?? '').trim().toLowerCase());
  const recipients = new Set<string>();
  if (enabled && !outboundRestriction(env) && (!env.SDC_ENV || env.SDC_ENV === 'development' || env.SDC_ENV === 'local')) {
    for (const entry of String(env.KAREOPS_TEST_RECIPIENTS ?? '').split(',')) {
      const digits = testPhoneDigits(entry);
      // An entry that is not a phone number is ignored, never widened.
      if (digits) recipients.add(digits);
    }
  }
  return { enabled, recipients };
}

export function isManualTesting(env: Record<string, string | undefined> = process.env): boolean {
  return manualTestingMode(env).enabled;
}

const refuse = (code: ConstructorParameters<typeof KareOpsPolicyError>[0], message: string) =>
  new KareOpsPolicyError(code, message);

const SEND_TYPES = new Set(['text', 'template', 'reaction']);

/**
 * Last check before a request leaves for Meta's /messages endpoint.
 * Throws KareOpsPolicyError (nothing was sent) when testing mode forbids it.
 */
export function assertManualTestingSend(
  body: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): void {
  const mode = manualTestingMode(env);
  if (!mode.enabled) return;
  const restriction = outboundRestriction(env);
  if (restriction) throw refuse('testing_message_not_allowed', restriction);
  // Read receipt / typing indicator: acknowledges an inbound message.
  if (!env.SDC_ENV && body.status === 'read' && body.type === undefined && body.to === undefined && body.recipient === undefined) return;

  if (!SEND_TYPES.has(String(body.type ?? ''))) {
    throw refuse('testing_message_not_allowed', 'Manual testing mode allows only text messages, utility templates and reactions.');
  }
  if (isHostedDevelopment(env) && body.type !== 'text') {
    throw refuse('testing_message_not_allowed', 'Hosted acceptance allows only manual text.');
  }
  // A business-scoped user id cannot be matched against the allowlist.
  const digits = typeof body.to === 'string' && body.recipient === undefined ? testPhoneDigits(body.to) : null;
  if (!digits || !mode.recipients.has(digits)) {
    throw refuse('testing_recipient_not_allowed', 'Manual testing mode: this number is not on the test recipient list. Nothing was sent.');
  }
}

/** Same allowlist check for callers that know the recipient before building a request. */
export function assertTestRecipient(phone: string, env: Record<string, string | undefined> = process.env): void {
  const mode = manualTestingMode(env);
  if (!mode.enabled) return;
  const restriction = outboundRestriction(env);
  if (restriction) throw refuse('testing_message_not_allowed', restriction);
  const digits = testPhoneDigits(phone);
  if (!digits || !mode.recipients.has(digits)) {
    throw refuse('testing_recipient_not_allowed', 'Manual testing mode: this number is not on the test recipient list. Nothing was sent.');
  }
}

export interface TemplateForTesting {
  category?: string | null;
  status?: string | null;
}

/** Message kinds and templates allowed in manual testing mode; null when allowed. */
export function manualTestingRefusal(
  message: { messageType: string; template?: TemplateForTesting | null },
  env: Record<string, string | undefined> = process.env,
): KareOpsPolicyError | null {
  if (!isManualTesting(env)) return null;
  const restriction = outboundRestriction(env);
  if (restriction) return refuse('testing_message_not_allowed', restriction);
  if (message.messageType === 'text') return null;
  if (message.messageType !== 'template') {
    return refuse('testing_message_not_allowed', 'Manual testing mode allows only text messages and approved utility templates.');
  }
  const t = message.template;
  const ok =
    !!t &&
    String(t.category ?? '').toLowerCase() === 'utility' &&
    String(t.status ?? '').toUpperCase() === 'APPROVED';
  return ok
    ? null
    : refuse('testing_template_not_allowed', 'Manual testing mode allows only synced, approved utility templates.');
}

/**
 * Automated messaging lock, independent of manual testing mode. Automations,
 * flows, AI auto-replies and their cron drains run only when the deployment
 * sets KAREOPS_AUTOMATED_MESSAGING=enabled; unset or any other value keeps
 * them off (fail closed), so switching testing mode off never resumes them.
 */
export function automatedMessagingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return !env.SDC_ENV && String(env.KAREOPS_AUTOMATED_MESSAGING ?? '').trim().toLowerCase() === 'enabled';
}

/**
 * SDC Phase 6B.5: the general automation families (automations, flows, AI auto-replies and their cron
 * drains) need their own switch, KAREOPS_GENERAL_AUTOMATION=enabled, on top of the global lock. Turning the
 * global lock on for a dedicated feature (the SDC welcome and its own switch) therefore never
 * starts them. Fail closed: unset or any other value keeps them off.
 */
export function generalAutomationEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return automatedMessagingEnabled(env) && String(env.KAREOPS_GENERAL_AUTOMATION ?? '').trim().toLowerCase() === 'enabled';
}

let warned = false;
/** True when automated work must not run. Logs once per process. */
export function automationSuspended(kind: string, env: Record<string, string | undefined> = process.env): boolean {
  const testing = isManualTesting(env);
  if (!testing && generalAutomationEnabled(env)) return false;
  if (!warned) {
    warned = true;
    const why = testing ? 'manual testing mode' : 'KAREOPS_AUTOMATED_MESSAGING and KAREOPS_GENERAL_AUTOMATION are not both "enabled"';
    console.warn(`[kareops] automated messaging suspended: ${why} (first refused: ${kind})`);
  }
  return true;
}
