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

export interface ManualTestingMode {
  enabled: boolean;
  /** Allowlisted recipients as bare digits (country code included). */
  recipients: ReadonlySet<string>;
}

const ON = new Set(['on', 'true', '1', 'yes']);
const PHONE_DIGITS = /^[1-9]\d{7,14}$/;

function outboundRestriction(env: Record<string, string | undefined>): string | null {
  if (!env.SDC_ENV) return null;
  if (isHostedDevelopment(env) || env.SDC_ENV === 'production') {
    return 'WhatsApp is inbound-only on this deployment pending verification of no-charge outbound sending.';
  }
  if (!ON.has(String(env.SDC_MESSAGING_ENABLED ?? '').trim().toLowerCase())) {
    return 'Outbound messaging is disabled on this deployment.';
  }
  return null;
}

/** Digits of an E.164-ish number, or null when it cannot be one. */
export function testPhoneDigits(value: string): string | null {
  const digits = String(value ?? '').trim().replace(/[\s()+-]/g, '');
  return PHONE_DIGITS.test(digits) ? digits : null;
}

export function manualTestingMode(env: Record<string, string | undefined> = process.env): ManualTestingMode {
  const enabled = Boolean(env.SDC_ENV) || ON.has(String(env.KAREOPS_MANUAL_TESTING ?? '').trim().toLowerCase());
  const recipients = new Set<string>();
  // Hosted acceptance is inbound-only until service-message pricing is accounted for.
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
