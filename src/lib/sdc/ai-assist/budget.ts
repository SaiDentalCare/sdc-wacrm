// ============================================================
// KareOps Connect (SDC Phase 9G) — AI token and spend reservations
// (sdc_010). Independent of the WhatsApp sender budget.
//
// Every provider request is preceded by an atomic reservation of its worst
// case under the approval's row lock; concurrent requests from any user or
// process can never together pass a daily or monthly cap. Pricing exists
// only in the operator's approval row: nothing here knows a price.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import type { AiAssistFeature, AiExecution } from './config';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const REQUEST_KEY = /^[A-Za-z0-9._:-]{16,200}$/;

export interface AiBudgetStatus {
  provider: string;
  model: string;
  enabled: boolean;
  paused: boolean;
  execution_mode: AiExecution;
  has_data_processing_ref: boolean;
  approval_ref: string;
  rate_card_ref: string;
  currency: string;
  input_micros_per_mtok: number;
  output_micros_per_mtok: number;
  max_input_tokens: number;
  max_output_tokens: number;
  daily_tokens: number;
  monthly_tokens: number;
  daily_micros: number;
  monthly_micros: number;
  features: string[];
  approved_at: string;
  expires_at: string;
  daily_micros_used: number;
  monthly_micros_used: number;
  daily_tokens_used: number;
  monthly_tokens_used: number;
  held_micros: number;
  unresolved: number;
  unknown: number;
  attempts: number;
}

const NUMERIC: (keyof AiBudgetStatus)[] = ['input_micros_per_mtok', 'output_micros_per_mtok', 'max_input_tokens', 'max_output_tokens',
  'daily_tokens', 'monthly_tokens', 'daily_micros', 'monthly_micros', 'daily_micros_used', 'monthly_micros_used',
  'daily_tokens_used', 'monthly_tokens_used', 'held_micros', 'unresolved', 'unknown', 'attempts'];

/** Approved providers with their usage. Null when unreadable (sdc_010 not applied): callers fail closed. */
export async function readAiBudgetStatus(admin: SupabaseClient, accountId: string): Promise<AiBudgetStatus[] | null> {
  try {
    const { data, error } = await admin.rpc('sdc_ai_budget_status', { p_account: accountId });
    if (error || !Array.isArray(data)) return null;
    // PostgREST returns bigint as number or string depending on size; normalise.
    return data.map((row: Record<string, unknown>) => {
      const out = { ...row } as Record<string, unknown>;
      for (const key of NUMERIC) out[key] = Number(row[key] ?? 0);
      out.features = Array.isArray(row.features) ? row.features : [];
      return out as unknown as AiBudgetStatus;
    });
  } catch {
    return null;
  }
}

/** The worst case the database will hold for a request, for display and pre-checks. */
export function worstCaseMicros(status: AiBudgetStatus, inputTokens: number): number {
  return Math.ceil((inputTokens * status.input_micros_per_mtok) / 1_000_000)
    + Math.ceil((status.max_output_tokens * status.output_micros_per_mtok) / 1_000_000);
}

export interface ReserveArgs {
  accountId: string;
  provider: string;
  model: string;
  requestKey: string;
  feature: AiAssistFeature;
  execution: AiExecution;
  inputTokens: number;
  userId: string;
  conversationId: string;
}

/** The attempt id, or null when the database refused (approval, cap, duplicate key) or was unreachable. */
export async function reserveAiBudget(admin: SupabaseClient, args: ReserveArgs): Promise<string | null> {
  if (!REQUEST_KEY.test(args.requestKey)) return null;
  try {
    const { data, error } = await admin.rpc('sdc_reserve_ai_budget', {
      p_account: args.accountId, p_provider: args.provider, p_model: args.model, p_key: args.requestKey,
      p_feature: args.feature, p_execution: args.execution, p_input_tokens: args.inputTokens,
      p_user: UUID.test(args.userId) ? args.userId : null,
      p_conversation: UUID.test(args.conversationId) ? args.conversationId : null,
    });
    return !error && typeof data === 'string' && UUID.test(data) ? data : null;
  } catch {
    return null;
  }
}

export type AttemptOutcome = 'succeeded' | 'released' | 'unknown';

/**
 * Best effort: a failed write leaves the attempt reserved, which keeps the full hold (the conservative
 * direction). Never logs prompt, draft or provider message content.
 */
export async function finishAiAttempt(
  admin: SupabaseClient, attemptId: string, accountId: string, outcome: AttemptOutcome,
  usage: { promptTokens: number; completionTokens: number } | null, code: string,
): Promise<boolean> {
  try {
    const { data, error } = await admin.rpc('sdc_finish_ai_attempt', {
      p_id: attemptId, p_account: accountId, p_outcome: outcome,
      p_input_tokens: usage ? usage.promptTokens : null, p_output_tokens: usage ? usage.completionTokens : null,
      p_code: /^[a-z_]{1,40}$/.test(code) ? code : null,
    });
    if (error || data !== outcome) {
      console.warn('[sdc] ai budget settlement unavailable; the hold is kept');
      return false;
    }
    return true;
  } catch {
    console.warn('[sdc] ai budget settlement unavailable; the hold is kept');
    return false;
  }
}

export type BudgetRefusal = { code: string; message: string };

/** Explains a refusal from the approval and usage read after it. Never more permissive than the database. */
export function budgetRefusal(
  status: AiBudgetStatus | undefined, args: Pick<ReserveArgs, 'model' | 'feature' | 'execution' | 'inputTokens'>,
  now = Date.now(),
): BudgetRefusal {
  if (!status) return { code: 'ai_model_not_approved', message: 'No operator approval exists for this AI provider on this account.' };
  if (!status.enabled) return { code: 'ai_model_not_approved', message: 'The operator approval for this AI provider is disabled.' };
  if (status.paused) return { code: 'ai_budget_paused', message: 'The operator paused AI spending for this provider.' };
  if (Date.parse(status.expires_at) <= now) return { code: 'ai_approval_expired', message: 'The operator approval for this AI provider has expired.' };
  if (status.model !== args.model) return { code: 'ai_model_not_approved', message: `The configured model is not the approved model (${status.model}).` };
  if (status.execution_mode !== args.execution) {
    return { code: 'ai_execution_not_approved', message: `The approval allows ${status.execution_mode} execution only.` };
  }
  if (status.execution_mode === 'external' && !status.has_data_processing_ref) {
    return { code: 'ai_execution_not_approved', message: 'External execution needs a recorded data-processing approval.' };
  }
  if (!status.features.includes(args.feature)) return { code: 'ai_feature_not_approved', message: 'This assistance feature is not in the operator approval.' };
  if (args.inputTokens > status.max_input_tokens) return { code: 'ai_input_too_large', message: 'The request exceeds the approved input limit. Shorten the text.' };
  const micros = worstCaseMicros(status, args.inputTokens);
  const tokens = args.inputTokens + status.max_output_tokens;
  if (status.daily_micros_used + micros > status.daily_micros || status.daily_tokens_used + tokens > status.daily_tokens) {
    return { code: 'ai_daily_budget_reached', message: 'The daily AI budget is reached. Reply personally, or ask the operator to review the budget.' };
  }
  if (status.monthly_micros_used + micros > status.monthly_micros || status.monthly_tokens_used + tokens > status.monthly_tokens) {
    return { code: 'ai_monthly_budget_reached', message: 'The monthly AI budget is reached. Reply personally, or ask the operator to review the budget.' };
  }
  return { code: 'ai_request_refused', message: 'The budget refused this request (it may already have been submitted). Generate a new draft if needed.' };
}
