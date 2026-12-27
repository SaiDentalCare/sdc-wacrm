// ============================================================
// KareOps Connect (SDC Phase 9G) — AI assistance readiness.
//
// availability(): cheap, for every member (the composer): deployment,
// clinic policy and account switches. The draft route re-checks everything,
// including the budget, on each request.
// overview(): admins only: configuration, operator approvals, prices,
// usage, holds, remaining budget, knowledge and actionable blockers. No key
// or key fragment is ever returned.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { clinicPolicyOptIn } from '../policy';

import { readAiBudgetStatus, type AiBudgetStatus } from './budget';
import { aiAssistDeployment, AI_ASSIST_FEATURES, loadAiAssistSettings, type AiAssistFeature, type AiAssistSettings } from './config';
import { listKnowledgeApprovals, type KnowledgeListing } from './knowledge';

type Environment = Record<string, string | undefined>;
type Features = Record<AiAssistFeature, boolean>;
const none = (): Features => ({ reply_suggestion: false, rewrite: false, translate: false });

export interface AiAssistAvailability {
  available: boolean;
  execution: 'mock' | 'external' | null;
  paused: boolean;
  features: Features;
}

export async function aiAssistAvailability(admin: SupabaseClient, accountId: string, env: Environment = process.env): Promise<AiAssistAvailability> {
  const deployment = aiAssistDeployment(env);
  const closed = { available: false, execution: deployment.execution, paused: deployment.paused, features: none() };
  if (!deployment.enabled) return closed;
  const [policy, settings] = await Promise.all([clinicPolicyOptIn(admin, accountId, 'externalAiEnabled'), loadAiAssistSettings(admin, accountId)]);
  if (!policy || !settings) return closed;
  if (settings.paused) return { ...closed, paused: true };
  const features = { reply_suggestion: settings.reply_suggestion, rewrite: settings.rewrite, translate: settings.translate };
  return { available: Object.values(features).some(Boolean), execution: deployment.execution, paused: false, features };
}

export interface Blocker { code: string; message: string }

export interface AiAssistOverview {
  deployment: ReturnType<typeof aiAssistDeployment>;
  policy: { external_ai_enabled: boolean };
  config: { configured: boolean; provider: string | null; model: string | null; active: boolean; has_key: boolean; provider_supported: boolean };
  settings: AiAssistSettings | null;
  approvals: (AiBudgetStatus & { expired: boolean; daily_micros_remaining: number; monthly_micros_remaining: number;
    daily_tokens_remaining: number; monthly_tokens_remaining: number })[] | null;
  knowledge: { approved: number; stale: number; documents: KnowledgeListing[] } | null;
  features: Features;
  blockers: Blocker[];
}

export async function aiAssistOverview(admin: SupabaseClient, accountId: string, env: Environment = process.env): Promise<AiAssistOverview> {
  const deployment = aiAssistDeployment(env);
  const [policy, settings, statuses, knowledge, configRow] = await Promise.all([
    clinicPolicyOptIn(admin, accountId, 'externalAiEnabled'),
    loadAiAssistSettings(admin, accountId),
    readAiBudgetStatus(admin, accountId),
    listKnowledgeApprovals(admin, accountId).catch(() => null),
    admin.from('ai_configs').select('provider, model, is_active, api_key').eq('account_id', accountId).maybeSingle()
      .then(({ data, error }) => (error ? null : data), () => null),
  ]);
  const config = {
    configured: Boolean(configRow),
    provider: configRow?.provider ?? null,
    model: configRow?.model ?? null,
    active: configRow?.is_active === true,
    has_key: Boolean(configRow?.api_key),
    provider_supported: configRow?.provider === 'openai' || configRow?.provider === 'anthropic',
  };
  const now = Date.now();
  const approvals = statuses?.map((row) => ({
    ...row,
    expired: Date.parse(row.expires_at) <= now,
    daily_micros_remaining: Math.max(0, row.daily_micros - row.daily_micros_used),
    monthly_micros_remaining: Math.max(0, row.monthly_micros - row.monthly_micros_used),
    daily_tokens_remaining: Math.max(0, row.daily_tokens - row.daily_tokens_used),
    monthly_tokens_remaining: Math.max(0, row.monthly_tokens - row.monthly_tokens_used),
  })) ?? null;
  const approval = approvals?.find((row) => row.provider === config.provider);

  const blockers: Blocker[] = [];
  const block = (code: string, message: string) => blockers.push({ code, message });
  if (!deployment.enabled) block('deployment', deployment.reason ?? 'AI assistance is off on this deployment.');
  if (!policy) block('policy', 'External AI is disabled in the clinic policy (KareOps policy, external AI).');
  if (!settings) block('migration', 'AI assistance tables are unavailable. The operator must apply sdc_010.');
  else if (settings.paused) block('paused', 'AI assistance is paused for this clinic.');
  else if (!AI_ASSIST_FEATURES.some((feature) => settings[feature])) block('features', 'No assistance feature is switched on.');
  if (!config.configured || !config.has_key) block('config', 'Save the AI provider, model and key in the setup form.');
  else if (!config.provider_supported) block('provider', 'Only OpenAI or Anthropic can be approved for guarded drafts.');
  else if (!config.active) block('inactive', 'Turn on the AI configuration in the setup form.');
  if (!approvals) block('budget', 'The AI budget is unavailable. The operator must apply sdc_010.');
  else if (config.provider_supported && !approval) block('approval', `No operator approval for ${config.provider}. The operator records pricing, limits and caps in sdc_ai_budget_approvals.`);
  else if (approval) {
    if (!approval.enabled) block('approval', 'The operator approval is disabled.');
    if (approval.paused) block('budget_paused', 'The operator paused AI spending.');
    if (approval.expired) block('approval_expired', 'The operator approval has expired.');
    if (approval.model !== config.model) block('model', `The configured model ${config.model} is not the approved model ${approval.model}.`);
    if (deployment.execution && approval.execution_mode !== deployment.execution) {
      block('execution', `The deployment runs ${deployment.execution} execution but the approval allows ${approval.execution_mode}.`);
    }
    if (approval.execution_mode === 'external' && !approval.has_data_processing_ref) block('dpa', 'External execution needs a data-processing approval reference.');
    if (approval.daily_micros_remaining <= 0 || approval.daily_tokens_remaining <= 0) block('daily_cap', 'The daily AI budget is used up.');
    if (approval.monthly_micros_remaining <= 0 || approval.monthly_tokens_remaining <= 0) block('monthly_cap', 'The monthly AI budget is used up.');
    if (approval.unknown > 0) block('unknown', `${approval.unknown} request(s) have an unknown outcome and keep their hold until the operator reconciles them.`);
  }

  const gatesOpen = deployment.enabled && policy && Boolean(settings && !settings.paused) && config.has_key && config.active &&
    config.provider_supported && Boolean(approval && approval.enabled && !approval.paused && !approval.expired && approval.model === config.model &&
    approval.execution_mode === deployment.execution && (approval.execution_mode === 'mock' || approval.has_data_processing_ref));
  const features = none();
  for (const feature of AI_ASSIST_FEATURES) {
    features[feature] = gatesOpen && Boolean(settings?.[feature]) && Boolean(approval?.features.includes(feature));
  }
  return {
    deployment,
    policy: { external_ai_enabled: policy },
    config,
    settings,
    approvals,
    knowledge: knowledge
      ? { approved: knowledge.filter((doc) => doc.category && !doc.stale).length, stale: knowledge.filter((doc) => doc.stale).length, documents: knowledge }
      : null,
    features,
    blockers,
  };
}
