// ============================================================
// KareOps Connect (SDC patch W3) — account-scoped feature policy.
//
// Three switches per account: marketing (broadcasts and marketing
// templates), outbound media (images, video, documents, audio and
// media-header templates) and external AI (any call to an AI
// provider). Stored in `sdc_account_policies` (supabase/sdc/sdc_001).
//
// Resolution: the account's row wins column by column; a NULL column or
// a missing row inherits the deployment default from
// KAREOPS_FEATURE_DEFAULTS ("restricted", the default, or "upstream").
// Any read failure resolves to RESTRICTED: a clinic deployment must
// never fall open because the policy could not be read.
//
// Every guard reads through the service role with an account id the
// server already trusts; nothing here takes an account id from a
// request body.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/flows/admin-client';

import { isManualTesting, manualTestingRefusal } from './testing-mode';
import { freeOnlyRefusal } from './free-only';

export interface KareOpsPolicy {
  marketingEnabled: boolean;
  outboundMediaEnabled: boolean;
  externalAiEnabled: boolean;
}

export type KareOpsFeature = keyof KareOpsPolicy;

export interface KareOpsPolicyRow {
  marketing_enabled: boolean | null;
  outbound_media_enabled: boolean | null;
  external_ai_enabled: boolean | null;
  updated_at?: string | null;
}

export const RESTRICTED_POLICY: KareOpsPolicy = Object.freeze({
  marketingEnabled: false,
  outboundMediaEnabled: false,
  externalAiEnabled: false,
});

export type KareOpsErrorCode =
  | 'marketing_disabled'
  | 'outbound_media_disabled'
  | 'external_ai_disabled'
  | 'template_unverified'
  | 'contact_opted_out'
  | 'consent_unavailable'
  | 'testing_recipient_not_allowed'
  | 'testing_message_not_allowed'
  | 'testing_template_not_allowed'
  | 'automation_suspended'
  // SDC Phase 6A free-only messaging (free-only.ts).
  | 'paid_message_blocked'
  | 'free_only_text_required'
  | 'service_window_closed'
  | 'service_window_unverified'
  // SDC Phase 6B.4 welcome automation (welcome.ts).
  | 'welcome_disabled'
  | 'welcome_not_eligible'
  | 'welcome_staff_handling'
  | 'welcome_already_sent'
  | 'welcome_stale'
  | 'welcome_unverifiable'
  | 'welcome_text_not_allowed'
  // SDC Phase 9B.1 utility templates on the Meta test sender (utility-templates.ts).
  | 'template_not_allowed'
  | 'template_changed'
  | 'template_params_invalid'
  // SDC Phase 9H marketing campaigns (marketing-consent.ts).
  | 'marketing_consent_required';

/** A refusal by clinic policy or patient consent. Never retryable as-is. */
export class KareOpsPolicyError extends Error {
  readonly code: KareOpsErrorCode;
  readonly status: number;
  constructor(code: KareOpsErrorCode, message: string, status = 403) {
    super(message);
    this.name = 'KareOpsPolicyError';
    this.code = code;
    this.status = status;
  }
}

export const FEATURE_ERRORS: Record<KareOpsFeature, { code: KareOpsErrorCode; message: string }> = {
  marketingEnabled: {
    code: 'marketing_disabled',
    message: 'Marketing messages and broadcasts are disabled for this clinic account.',
  },
  outboundMediaEnabled: {
    code: 'outbound_media_disabled',
    message: 'Sending images, video, audio or documents is disabled for this clinic account.',
  },
  externalAiEnabled: {
    code: 'external_ai_disabled',
    message: 'External AI providers are disabled for this clinic account.',
  },
};

/** Deployment default for any setting an account has not chosen. */
export function policyDefaults(env: Record<string, string | undefined> = process.env): KareOpsPolicy {
  const mode = (env.KAREOPS_FEATURE_DEFAULTS ?? 'restricted').trim().toLowerCase();
  const enabled = mode === 'upstream';
  return { marketingEnabled: enabled, outboundMediaEnabled: enabled, externalAiEnabled: enabled };
}

export function resolvePolicy(row: KareOpsPolicyRow | null, defaults: KareOpsPolicy): KareOpsPolicy {
  return {
    marketingEnabled: row?.marketing_enabled ?? defaults.marketingEnabled,
    outboundMediaEnabled: row?.outbound_media_enabled ?? defaults.outboundMediaEnabled,
    externalAiEnabled: row?.external_ai_enabled ?? defaults.externalAiEnabled,
  };
}

// Short per-process cache: a broadcast or webhook burst reads the policy
// many times. Changes made through /api/kareops/policy invalidate it
// immediately in that process; other processes converge within the TTL.
// A generation counter stops a read that started BEFORE an invalidation
// from caching the old value after it.
const CACHE_TTL_MS = 5_000;
const cache = new Map<string, { at: number; policy: KareOpsPolicy }>();
let generation = 0;

export function invalidateKareOpsPolicy(accountId?: string): void {
  generation++;
  if (accountId) cache.delete(accountId);
  else cache.clear();
}

export async function getKareOpsPolicy(
  accountId: string,
  db: SupabaseClient = supabaseAdmin(),
): Promise<KareOpsPolicy> {
  // Manual testing mode (testing-mode.ts) overrides every account row.
  if (isManualTesting()) return RESTRICTED_POLICY;
  const hit = cache.get(accountId);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.policy;
  const startedAt = generation;

  const { data, error } = await db
    .from('sdc_account_policies')
    .select('marketing_enabled, outbound_media_enabled, external_ai_enabled')
    .eq('account_id', accountId)
    .maybeSingle();

  if (error) {
    // Codes only: never log the payload. Not cached, so recovery is immediate.
    console.error('[kareops] policy read failed; restricting account:', error.code ?? 'unknown');
    return RESTRICTED_POLICY;
  }

  const policy = resolvePolicy((data as KareOpsPolicyRow | null) ?? null, policyDefaults());
  if (generation === startedAt) cache.set(accountId, { at: Date.now(), policy });
  return policy;
}

export async function isFeatureEnabled(accountId: string, feature: KareOpsFeature): Promise<boolean> {
  return (await getKareOpsPolicy(accountId))[feature];
}

const POLICY_COLUMN = {
  marketingEnabled: 'marketing_enabled',
  outboundMediaEnabled: 'outbound_media_enabled',
  externalAiEnabled: 'external_ai_enabled',
} as const satisfies Record<KareOpsFeature, keyof KareOpsPolicyRow>;

/**
 * SDC 9G/9H: the clinic's own explicit opt-in for a guarded SDC feature (AI assistance, marketing
 * campaigns), read from its sdc_account_policies row on every call. Manual testing mode restricts the
 * effective policy on every SDC deployment, so the guarded features cannot use getKareOpsPolicy; each has
 * its own deployment switches, budget and approval, and this records only that a clinic admin said yes.
 * No deployment default applies: a missing row, NULL (inherit) or a read failure is false. The effective
 * policy, and with it every upstream path, is unchanged.
 */
export async function clinicPolicyOptIn(db: SupabaseClient, accountId: string, feature: KareOpsFeature): Promise<boolean> {
  const column = POLICY_COLUMN[feature];
  const { data, error } = await db.from('sdc_account_policies').select(column).eq('account_id', accountId).maybeSingle();
  if (error) {
    console.error('[kareops] policy read failed; guarded feature off:', error.code ?? 'unknown');
    return false;
  }
  return (data as Record<string, unknown> | null)?.[column] === true;
}

/** Throws KareOpsPolicyError when the feature is off for the account. */
export async function assertFeatureEnabled(accountId: string, feature: KareOpsFeature): Promise<void> {
  if (await isFeatureEnabled(accountId, feature)) return;
  const { code, message } = FEATURE_ERRORS[feature];
  throw new KareOpsPolicyError(code, message);
}

const MEDIA_KINDS = new Set(['image', 'video', 'document', 'audio']);
const MEDIA_HEADERS = new Set(['image', 'video', 'document']);

export interface TemplateLike {
  category?: string | null;
  header_type?: string | null;
}

/** Pure check for one outbound message against a resolved policy. */
export function policyRefusal(
  policy: KareOpsPolicy,
  message: { messageType: string; template?: TemplateLike | null; templateKnown?: boolean },
): KareOpsPolicyError | null {
  const { messageType, template } = message;
  if (MEDIA_KINDS.has(messageType) && !policy.outboundMediaEnabled) {
    return new KareOpsPolicyError(FEATURE_ERRORS.outboundMediaEnabled.code, FEATURE_ERRORS.outboundMediaEnabled.message);
  }
  if (messageType !== 'template') return null;

  if (!template) {
    // Without the synced row neither the category nor the header kind can
    // be verified. Refuse while either restriction is active.
    if (!policy.marketingEnabled || !policy.outboundMediaEnabled) {
      return new KareOpsPolicyError(
        'template_unverified',
        'This template is not synced locally, so its category and header cannot be verified. Run "Sync from Meta" in Settings → Templates.',
      );
    }
    return null;
  }
  if (!policy.marketingEnabled && String(template.category ?? '').toLowerCase() === 'marketing') {
    return new KareOpsPolicyError(FEATURE_ERRORS.marketingEnabled.code, 'Marketing templates are disabled for this clinic account.');
  }
  if (!policy.outboundMediaEnabled && MEDIA_HEADERS.has(String(template.header_type ?? '').toLowerCase())) {
    return new KareOpsPolicyError(
      FEATURE_ERRORS.outboundMediaEnabled.code,
      'Templates with an image, video or document header are disabled for this clinic account.',
    );
  }
  return null;
}

/** Throws when the message kind or template is not allowed for the account. */
export async function assertMessageAllowed(
  accountId: string,
  message: { messageType: string; template?: (TemplateLike & { status?: string | null }) | null },
): Promise<void> {
  const refusal =
    manualTestingRefusal(message) ??
    // SDC Phase 6A: free-only mode refuses templates and non-text before the policy is read.
    freeOnlyRefusal(message) ??
    policyRefusal(await getKareOpsPolicy(accountId), message);
  if (refusal) throw refusal;
}
