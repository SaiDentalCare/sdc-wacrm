// ============================================================
// KareOps Connect (SDC Phase 9B.1) — staff-confirmed utility templates on the
// dedicated, unfunded Meta test sender only.
//
// Deployment switches (server environment only, default off):
//   SDC_UTILITY_TEMPLATES=enabled
//   SDC_UTILITY_TEMPLATE_ALLOWLIST=appointment_update:en_US,…   exact name:language pairs
//
// Effective only on hosted development with SDC_WHATSAPP_ACCEPTANCE=meta_test_text and every
// existing acceptance gate (account, sender pinning, Billing Hub attestation, recipient allowlist).
// Simulation keeps its own KAREOPS_SIMULATE_TEMPLATES path. Production, marketing and authentication
// templates stay refused.
//
// SDC 9B.2: SDC_LIVE_UTILITY_TEMPLATES=enabled extends the same allowlist to the controlled live sender
// (SDC_WHATSAPP_ACCEPTANCE=live_business). Each live template submission first reserves the sender's
// operator-approved template ceiling (budget feature `utility_template`, or `reminder` for Dental
// reminders; sdc_007); no approved template ceiling, feature or remaining cap refuses it before Meta.
//
// A template may be sent outside the 23-hour service window (free-form text still may not). Before
// each submission the synced row is checked locally, then Meta is asked again for its current status,
// category, language and components. The send chokepoint refuses any template that this check did
// not approve for the same request.
//
// Buttons: QUICK_REPLY and PHONE_NUMBER, and static URL buttons that open the patient portal
// (`https://<origin>/portal…`, origin listed in KAREOPS_WELCOME_LINK_ORIGINS, no query, fragment or
// credentials). Any other button type or destination is refused.
//
// Content binding: GET /api/v1/templates publishes `content_hash` for each synced row. Dental binds it
// at confirmation and sends it back; a different hash at submission is refused (`template_changed`).
// ============================================================

import { createHash } from 'node:crypto';
import { KareOpsPolicyError } from './policy';
import { isHostedDevelopment } from './environment';
import { metaApiBase } from '@/lib/whatsapp/meta-version';

type Environment = Record<string, string | undefined>;

/** Positional variables only ({{1}}, {{2}}…). Named variables are refused in this phase. */
const POSITIONAL = /\{\{\s*(\d+)\s*\}\}/g;
const NAMED = /\{\{\s*[A-Za-z_]\w*\s*\}\}/;
const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
const LANGUAGE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
/**
 * Short, single-line, link-free values limit what a template value can carry. These checks cannot
 * recognise clinical information; keeping it out depends on the approved template wording and staff review.
 */
export const UTILITY_PARAM_MAX = 60;
const LINK = /(?:https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|in|net|org|io|app|me|link|ly)\b)/i;
const MAX_VARIABLES = 10;
const STATIC_BUTTONS = new Set(['QUICK_REPLY', 'PHONE_NUMBER', 'URL']);
const CONTENT_HASH = /^[a-f0-9]{64}$/;

export interface UtilityTemplateDelivery {
  enabled: boolean;
  /** SDC 9B.2: enabled on the controlled live sender (budgeted), not the unfunded test sender. */
  live: boolean;
  allowlist: ReadonlySet<string>;
}

/** Exact `name:language` pairs from a comma-separated switch value. SDC 9H reuses it for marketing templates. */
export function parseTemplateAllowlist(value: string | undefined): ReadonlySet<string> {
  const entries = new Set<string>();
  for (const raw of String(value ?? '').split(',')) {
    const [name, language, extra] = raw.trim().split(':');
    // An entry that is not exactly name:language is ignored, never widened.
    if (extra === undefined && name && language && TEMPLATE_NAME.test(name) && LANGUAGE.test(language)) entries.add(`${name}:${language}`);
  }
  return entries;
}

export function utilityTemplateAllowlist(env: Environment = process.env): ReadonlySet<string> {
  return parseTemplateAllowlist(env.SDC_UTILITY_TEMPLATE_ALLOWLIST);
}

const switchOn = (value: string | undefined) => String(value ?? '').trim().toLowerCase() === 'enabled';

/** The deployment switches. Hosted development only: the unfunded Meta test sender, or the controlled live sender. */
export function utilityTemplateDelivery(env: Environment = process.env): UtilityTemplateDelivery {
  const allowlist = utilityTemplateAllowlist(env);
  const base = isHostedDevelopment(env) && switchOn(env.SDC_UTILITY_TEMPLATES) && allowlist.size > 0;
  const live = base && env.SDC_WHATSAPP_ACCEPTANCE === 'live_business' && switchOn(env.SDC_LIVE_UTILITY_TEMPLATES);
  const enabled = live || (base && env.SDC_WHATSAPP_ACCEPTANCE === 'meta_test_text');
  return { enabled, live, allowlist: enabled ? allowlist : new Set() };
}

const refuse = (code: 'template_not_allowed' | 'template_changed' | 'template_params_invalid', message: string) =>
  new KareOpsPolicyError(code, message);

const NOT_ALLOWED = 'Only allowlisted, approved utility templates in the exact language can be sent on the approved sender. Nothing was sent.';
const CHANGED = 'Meta reports a different status, category, language or content for this template. Sync templates and prepare the message again. Nothing was sent.';
const PARAMS = `Fill in every template value: 1 to ${UTILITY_PARAM_MAX} characters, one line, no links and no clinical details. Nothing was sent.`;

interface ButtonLike { type?: string | null; url?: string | null; text?: string | null; phone_number?: string | null }
interface TemplateRowLike {
  name?: string | null;
  language?: string | null;
  category?: string | null;
  status?: string | null;
  header_type?: string | null;
  header_content?: string | null;
  body_text?: string | null;
  footer_text?: string | null;
  buttons?: ButtonLike[] | null;
}

/** Highest positional placeholder, or -1 when the text uses named or non-contiguous variables. */
export function positionalVariableCount(text: string | null | undefined): number {
  const source = String(text ?? '');
  if (NAMED.test(source)) return -1;
  const seen = new Set<number>();
  for (const match of source.matchAll(POSITIONAL)) seen.add(Number(match[1]));
  const max = seen.size ? Math.max(...seen) : 0;
  return max === seen.size && max <= MAX_VARIABLES ? max : -1;
}

/**
 * Origins a static URL button may open: the clinic's patient portal origins, already configured for
 * Connect as KAREOPS_WELCOME_LINK_ORIGINS (https, or http for localhost only). Empty: no URL buttons.
 */
export function portalButtonOrigins(env: Environment = process.env): Set<string> {
  const out = new Set<string>();
  for (const raw of String(env.KAREOPS_WELCOME_LINK_ORIGINS ?? '').split(',')) {
    try {
      const url = new URL(raw.trim());
      const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
      if ((url.protocol === 'https:' || (local && url.protocol === 'http:')) && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password) out.add(url.origin);
    } catch { /* ignored: not an origin */ }
  }
  return out;
}

/** A static URL button may only open a portal page on an allowed origin, with nothing appended. */
export function portalButtonUrlAllowed(value: unknown, env: Environment = process.env): boolean {
  try {
    const url = new URL(String(value ?? ''));
    return portalButtonOrigins(env).has(url.origin) && !url.search && !url.hash && !url.username && !url.password &&
      (url.pathname === '/portal' || url.pathname.startsWith('/portal/')) && !/\{\{/.test(String(value));
  } catch {
    return false;
  }
}

/** Anything but a QUICK_REPLY, a PHONE_NUMBER or a static portal URL button. */
const unsafeButton = (button: ButtonLike, env: Environment = process.env) => {
  const type = String(button.type ?? '').toUpperCase();
  return !STATIC_BUTTONS.has(type) || (type === 'URL' && !portalButtonUrlAllowed(button.url, env));
};

/**
 * Local check of the synced row, before anything is reserved or sent. Exact language, allowlisted,
 * APPROVED, UTILITY, no media or variable header, no dynamic buttons, positional body variables.
 */
export function assertAllowlistedUtilityTemplate(
  row: TemplateRowLike | null,
  requestedLanguage: string | null | undefined,
  env: Environment = process.env,
): number {
  const delivery = utilityTemplateDelivery(env);
  return assertAllowlistedTemplateRow(row, requestedLanguage, { enabled: delivery.enabled, allowlist: delivery.allowlist, category: 'utility', message: NOT_ALLOWED }, env);
}

/** The gate one template family is checked against (SDC 9B utility, SDC 9H marketing). */
export interface TemplateGate {
  enabled: boolean;
  allowlist: ReadonlySet<string>;
  category: 'utility' | 'marketing';
  message: string;
}

/**
 * The shared local check: switch on, exact allowlisted `name:language`, APPROVED, the gate's category, no
 * media or variable header, only QUICK_REPLY, PHONE_NUMBER or static portal URL buttons, positional body
 * variables. Returns the number of body variables. Any other component or value fails closed.
 */
export function assertAllowlistedTemplateRow(
  row: TemplateRowLike | null,
  requestedLanguage: string | null | undefined,
  gate: TemplateGate,
  env: Environment = process.env,
): number {
  const header = row?.header_type ? String(row.header_type).toLowerCase() : null;
  const variables = positionalVariableCount(row?.body_text);
  if (!gate.enabled || !row?.name || !row.language || requestedLanguage !== row.language ||
      !gate.allowlist.has(`${row.name}:${row.language}`) ||
      String(row.status ?? '').toUpperCase() !== 'APPROVED' || String(row.category ?? '').toLowerCase() !== gate.category ||
      (header && header !== 'text') || (header === 'text' && /\{\{/.test(String(row.header_content ?? ''))) ||
      (row.buttons ?? []).some((button) => unsafeButton(button, env)) || variables < 0) {
    throw refuse('template_not_allowed', gate.message);
  }
  return variables;
}

/** Body values: exactly one per variable, short, one line, no links. Header and button values are refused. */
export function assertUtilityTemplateParams(expected: number, body: unknown[], extra: { headerText?: unknown; buttonParams?: unknown } = {}): string[] {
  const values = body.map((value) => (typeof value === 'string' ? value.trim() : ''));
  const buttons = extra.buttonParams && typeof extra.buttonParams === 'object' ? Object.keys(extra.buttonParams as object) : [];
  if (values.length !== expected || (typeof extra.headerText === 'string' && extra.headerText.trim()) || buttons.length ||
      values.some((value) => !value || value.length > UTILITY_PARAM_MAX || /[\n\r\t]/.test(value) || / {4,}/.test(value) || LINK.test(value))) {
    throw refuse('template_params_invalid', PARAMS);
  }
  return values;
}

interface MetaComponent { type?: string; format?: string; text?: string; buttons?: ButtonLike[] }
interface MetaTemplate { name?: string; language?: string; status?: string; category?: string; components?: MetaComponent[] }

const norm = (value: unknown) => String(value ?? '').replace(/\r\n/g, '\n').trim();
const buttonShape = (buttons: ButtonLike[] | null | undefined) =>
  (buttons ?? []).map((button) => `${String(button.type ?? '').toUpperCase()}|${norm(button.text)}|${norm(button.url)}|${norm(button.phone_number)}`).join('\n');

/** The parts of a template that decide what is sent, from the synced row. */
function rowShape(row: TemplateRowLike): string {
  const header = row.header_type ? String(row.header_type).toLowerCase() : null;
  return JSON.stringify([header === 'text' ? norm(row.header_content) : null, norm(row.body_text), norm(row.footer_text) || null, buttonShape(row.buttons)]);
}

/** The same parts from Meta's current definition. A media or unknown header never matches a row. */
function metaShape(template: MetaTemplate): string {
  const parts = template.components ?? [];
  const header = parts.find((part) => String(part.type).toUpperCase() === 'HEADER');
  const body = parts.find((part) => String(part.type).toUpperCase() === 'BODY');
  const footer = parts.find((part) => String(part.type).toUpperCase() === 'FOOTER');
  const buttons = parts.find((part) => String(part.type).toUpperCase() === 'BUTTONS');
  const headerText = header ? (String(header.format ?? '').toUpperCase() === 'TEXT' ? norm(header.text) : `media:${header.format}`) : null;
  return JSON.stringify([headerText, norm(body?.text), norm(footer?.text) || null, buttonShape(buttons?.buttons)]);
}

/**
 * The synced row's identity and every part that decides what is sent, hashed. Published by
 * GET /api/v1/templates as `content_hash` and bound by Dental from preview to submission.
 */
export function templateContentHash(row: TemplateRowLike): string {
  return createHash('sha256').update(JSON.stringify([
    String(row.name ?? ''), String(row.language ?? ''), String(row.category ?? '').toLowerCase(),
    String(row.status ?? '').toUpperCase(), rowShape(row),
  ])).digest('hex');
}

/** Refuses unless `expected` is the current row's content hash. `required`: Dental always sends one. */
export function assertTemplateContentHash(row: TemplateRowLike, expected: unknown, required: boolean): void {
  if (expected == null && !required) return;
  if (typeof expected !== 'string' || !CONTENT_HASH.test(expected) || expected !== templateContentHash(row)) {
    throw refuse('template_changed', CHANGED);
  }
}

/**
 * Asks Meta for the template's current definition with the submitting token, immediately before
 * submission. No cache: every send reads it again. Refuses unless it is still APPROVED, UTILITY, in
 * the exact language and identical to the synced row the staff member saw.
 */
export async function revalidateUtilityTemplate(args: {
  wabaId: string;
  accessToken: string;
  row: TemplateRowLike;
  language: string;
  bodyParams: number;
}): Promise<string> {
  await revalidateTemplateDefinition(args, 'UTILITY', NOT_ALLOWED);
  return `${args.row.name}:${args.language}`;
}

/**
 * Meta's current definition of one template, read with the submitting token immediately before submission
 * (no cache). Refuses unless it is still APPROVED, in `category`, in the exact language, identical to the
 * synced row and free of any button this phase never sends. SDC 9H uses it with MARKETING.
 */
export async function revalidateTemplateDefinition(args: {
  wabaId: string;
  accessToken: string;
  row: TemplateRowLike;
  language: string;
  bodyParams: number;
}, category: 'UTILITY' | 'MARKETING', notAllowed: string): Promise<void> {
  const url = new URL(`${metaApiBase()}/${args.wabaId}/message_templates`);
  url.searchParams.set('name', String(args.row.name));
  url.searchParams.set('fields', 'name,language,status,category,components');
  url.searchParams.set('limit', '50');
  let live: MetaTemplate | undefined;
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${args.accessToken}` },
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) {
      const data = await response.json() as { data?: MetaTemplate[] };
      live = (Array.isArray(data.data) ? data.data : []).find((item) => item.name === args.row.name && item.language === args.language);
    }
  } catch { /* Unverified: refused below. */ }
  const body = live?.components?.find((part) => String(part.type).toUpperCase() === 'BODY');
  // A button type or destination this phase never sends (for example OTP, FLOW or an external URL).
  if ((live?.components ?? []).some((part) => String(part.type).toUpperCase() === 'BUTTONS' && (part.buttons ?? []).some((button) => unsafeButton(button)))) {
    throw refuse('template_not_allowed', notAllowed);
  }
  if (!live || String(live.status).toUpperCase() !== 'APPROVED' || String(live.category).toUpperCase() !== category ||
      metaShape(live) !== rowShape(args.row) || positionalVariableCount(body?.text) !== args.bodyParams) {
    throw refuse('template_changed', CHANGED);
  }
}
