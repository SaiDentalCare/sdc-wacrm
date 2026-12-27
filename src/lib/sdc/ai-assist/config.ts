// ============================================================
// KareOps Connect (SDC Phase 9G) — guarded AI assistance: deployment
// switches and the per-account feature switches / emergency pause.
//
// On any SDC deployment (SDC_ENV set) external AI runs only through the
// guarded draft pipeline (assist.ts). It is off unless every layer allows it:
//   1. deployment: SDC_AI_ASSIST=enabled, never on SDC_ENV=production;
//   2. execution: SDC_AI_EXECUTION=mock (default, no provider request) or
//      external (hosted development only, and the operator approval must say
//      external with a data-processing reference);
//   3. deployment emergency pause: SDC_AI_ASSIST_PAUSED=true;
//   4. clinic policy external_ai_enabled (sdc_001);
//   5. account switches and pause (sdc_ai_assist_settings, sdc_010);
//   6. operator approval, pricing and caps (sdc_ai_budget_approvals, sdc_010).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { isHostedDevelopment } from '../environment';

type Environment = Record<string, string | undefined>;

export type AiAssistFeature = 'reply_suggestion' | 'rewrite' | 'translate';
export const AI_ASSIST_FEATURES: readonly AiAssistFeature[] = ['reply_suggestion', 'rewrite', 'translate'];
export type AiExecution = 'mock' | 'external';

export interface AiAssistDeployment {
  /** An SDC deployment: the guarded pipeline is the only external AI path. */
  sdc: boolean;
  enabled: boolean;
  execution: AiExecution | null;
  paused: boolean;
  productionBlocked: boolean;
  timeoutMs: number;
  contextMessages: number;
  reason: string | null;
}

const clamp = (value: unknown, fallback: number, min: number, max: number) => {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, n)) : fallback;
};

export function aiAssistDeployment(env: Environment = process.env): AiAssistDeployment {
  const sdc = Boolean(env.SDC_ENV);
  const base = {
    sdc,
    execution: null,
    paused: env.SDC_AI_ASSIST_PAUSED === 'true',
    productionBlocked: env.SDC_ENV === 'production',
    timeoutMs: clamp(env.SDC_AI_TIMEOUT_MS, 15_000, 2_000, 20_000),
    contextMessages: clamp(env.SDC_AI_CONTEXT_MESSAGES, 6, 1, 10),
  };
  const off = (reason: string | null): AiAssistDeployment => ({ ...base, enabled: false, reason });
  if (!sdc) return off(null);
  if (env.SDC_ENV === 'production') return off('External AI is blocked on the production deployment pending approval.');
  if (!isHostedDevelopment(env) && env.SDC_ENV !== 'local') return off('External AI is not available on this deployment.');
  if (String(env.SDC_AI_ASSIST ?? '').trim().toLowerCase() !== 'enabled') {
    return off('AI assistance is off on this deployment (SDC_AI_ASSIST).');
  }
  const execution = String(env.SDC_AI_EXECUTION ?? 'mock').trim().toLowerCase();
  if (execution !== 'mock' && execution !== 'external') return off('SDC_AI_EXECUTION must be mock or external.');
  if (execution === 'external' && !isHostedDevelopment(env)) {
    return off('External AI execution is available only on the hosted development deployment.');
  }
  if (base.paused) return { ...base, execution, enabled: false, reason: 'AI assistance is paused on this deployment (SDC_AI_ASSIST_PAUSED).' };
  return { ...base, execution, enabled: true, reason: null };
}

/**
 * Upstream routes that would call a provider outside the guarded pipeline (connection test, playground,
 * credential validation, embeddings) are refused on every SDC deployment. Spend there is not budgeted.
 */
export function unguardedAiBlocked(env: Environment = process.env): boolean {
  return Boolean(env.SDC_ENV);
}
export const UNGUARDED_AI_MESSAGE =
  'On KareOps Connect, external AI runs only through reviewed inbox drafts with approved budgets.';

export interface AiAssistSettings {
  reply_suggestion: boolean;
  rewrite: boolean;
  translate: boolean;
  paused: boolean;
  paused_at: string | null;
  updated_at: string | null;
}

export const DEFAULT_AI_ASSIST_SETTINGS: AiAssistSettings = Object.freeze({
  reply_suggestion: false, rewrite: false, translate: false, paused: false, paused_at: null, updated_at: null,
});

/** The account's switches. Null when they cannot be read (sdc_010 not applied): callers fail closed. */
export async function loadAiAssistSettings(admin: SupabaseClient, accountId: string): Promise<AiAssistSettings | null> {
  try {
    const { data, error } = await admin
      .from('sdc_ai_assist_settings')
      .select('reply_suggestion, rewrite, translate, paused, paused_at, updated_at')
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) return null;
    if (!data) return { ...DEFAULT_AI_ASSIST_SETTINGS };
    return {
      reply_suggestion: data.reply_suggestion === true,
      rewrite: data.rewrite === true,
      translate: data.translate === true,
      // Anything but an explicit false keeps the pause on.
      paused: data.paused !== false,
      paused_at: data.paused_at ?? null,
      updated_at: data.updated_at ?? null,
    };
  } catch {
    return null;
  }
}

export type AiAssistSettingsPatch = Partial<Pick<AiAssistSettings, AiAssistFeature | 'paused'>>;

/** Validates an admin patch: only known boolean fields. */
export function parseSettingsPatch(body: unknown): AiAssistSettingsPatch | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const patch: AiAssistSettingsPatch = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (!(AI_ASSIST_FEATURES as readonly string[]).includes(key) && key !== 'paused') return null;
    if (typeof value !== 'boolean') return null;
    patch[key as keyof AiAssistSettingsPatch] = value;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

export async function saveAiAssistSettings(
  admin: SupabaseClient, accountId: string, userId: string, patch: AiAssistSettingsPatch,
): Promise<boolean> {
  const now = new Date().toISOString();
  const row: Record<string, unknown> = { account_id: accountId, ...patch, updated_by: userId, updated_at: now };
  if (patch.paused === true) row.paused_at = now;
  if (patch.paused === false) row.paused_at = null;
  const { error } = await admin.from('sdc_ai_assist_settings').upsert(row, { onConflict: 'account_id' });
  return !error;
}
