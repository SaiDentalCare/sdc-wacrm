// ============================================================
// KareOps Connect (SDC Phase 9H) — marketing campaign deployment switches and marketing template checks.
//
// Deployment switches (server environment only, default off; no route, account or request can change them):
//   SDC_MARKETING_CAMPAIGNS=enabled                 the guarded campaign runtime and its UI
//   SDC_MARKETING_TEMPLATE_ALLOWLIST=name:lang,…    exact Meta-approved MARKETING templates
//   SDC_MARKETING_PAUSED=true                       deployment-wide emergency pause: nothing starts or dispatches
// Execution stage, from the existing hosted acceptance mode (hosted development only):
//   simulation  SDC_WHATSAPP_ACCEPTANCE=simulation + KAREOPS_SIMULATE_BROADCAST=true. No provider call, no charge.
//   live        SDC_WHATSAPP_ACCEPTANCE=live_business + SDC_LIVE_MARKETING_CAMPAIGNS=enabled. Every submission
//               reserves from the campaign's operator-approved budget hold (sdc_011).
// The unfunded Meta test sender (meta_test_text) never sends marketing. Production is blocked.
//
// Templates reuse the 9B.1 checks: exact allowlisted name and language, APPROVED, MARKETING (never utility or
// authentication), text-only header without variables, QUICK_REPLY / PHONE_NUMBER / static portal URL buttons,
// positional variables with short, link-free static values, the synced content hash bound at approval, and
// Meta's current definition read again before every submission.
// ============================================================

import { isHostedDevelopment } from './environment';
import { assertAllowlistedTemplateRow, parseTemplateAllowlist, revalidateTemplateDefinition } from './utility-templates';

type Environment = Record<string, string | undefined>;

export type CampaignExecution = 'simulation' | 'live';

export interface MarketingCampaignDeployment {
  sdc: boolean;
  enabled: boolean;
  execution: CampaignExecution | null;
  paused: boolean;
  productionBlocked: boolean;
  allowlist: ReadonlySet<string>;
  reason: string | null;
}

const switchOn = (value: string | undefined) => String(value ?? '').trim().toLowerCase() === 'enabled';

export function marketingCampaignDeployment(env: Environment = process.env): MarketingCampaignDeployment {
  const sdc = Boolean(env.SDC_ENV);
  const productionBlocked = env.SDC_ENV === 'production';
  const hosted = isHostedDevelopment(env);
  const mode = hosted ? env.SDC_WHATSAPP_ACCEPTANCE : undefined;
  const execution: CampaignExecution | null = mode === 'simulation' && env.KAREOPS_SIMULATE_BROADCAST === 'true' ? 'simulation'
    : mode === 'live_business' && switchOn(env.SDC_LIVE_MARKETING_CAMPAIGNS) ? 'live' : null;
  const allowlist = parseTemplateAllowlist(env.SDC_MARKETING_TEMPLATE_ALLOWLIST);
  const reason = !sdc ? 'Guarded marketing campaigns exist only on SDC deployments.'
    : productionBlocked ? 'Marketing campaigns are blocked in production pending approval.'
    : !switchOn(env.SDC_MARKETING_CAMPAIGNS) ? 'Marketing campaigns are off on this deployment (SDC_MARKETING_CAMPAIGNS).'
    : !hosted ? 'Marketing campaigns run on hosted development only.'
    : !execution ? 'No campaign stage is enabled: simulation needs KAREOPS_SIMULATE_BROADCAST=true, live needs SDC_LIVE_MARKETING_CAMPAIGNS on the controlled live sender.'
    : allowlist.size === 0 ? 'No marketing template is allowlisted (SDC_MARKETING_TEMPLATE_ALLOWLIST).'
    : null;
  const enabled = reason === null;
  return {
    sdc, enabled, execution: enabled ? execution : null, paused: String(env.SDC_MARKETING_PAUSED ?? '').trim() === 'true',
    productionBlocked, allowlist: enabled ? allowlist : new Set(), reason,
  };
}

const NOT_ALLOWED = 'Only allowlisted, Meta-approved marketing templates in the exact language, with a text header, static values and supported buttons, can be sent in a campaign. Nothing was sent.';

interface TemplateRowLike {
  name?: string | null; language?: string | null; category?: string | null; status?: string | null;
  header_type?: string | null; header_content?: string | null; body_text?: string | null; footer_text?: string | null;
  buttons?: { type?: string | null; url?: string | null; text?: string | null; phone_number?: string | null }[] | null;
}

/** Local check of the synced row before anything is reserved or sent. Returns the number of body variables. */
export function assertAllowlistedMarketingTemplate(row: TemplateRowLike | null, language: string | null | undefined, env: Environment = process.env): number {
  const deployment = marketingCampaignDeployment(env);
  return assertAllowlistedTemplateRow(row, language, {
    enabled: deployment.enabled, allowlist: deployment.allowlist, category: 'marketing', message: NOT_ALLOWED,
  }, env);
}

/** Marks a template Meta revalidated as MARKETING for one campaign submission; the chokepoint checks it. */
export const MARKETING_VERIFIED_PREFIX = 'marketing:';

export async function revalidateMarketingTemplate(args: {
  wabaId: string; accessToken: string; row: TemplateRowLike; language: string; bodyParams: number;
}): Promise<string> {
  await revalidateTemplateDefinition(args, 'MARKETING', NOT_ALLOWED);
  return `${MARKETING_VERIFIED_PREFIX}${args.row.name}:${args.language}`;
}
