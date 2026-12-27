// ============================================================
// KareOps Connect (SDC Phase 9G) — the guarded draft pipeline.
//
// Staff ask for a reply suggestion, a rewrite or a translation of their own
// text. The result is returned to the composer only: this module never sends,
// stores a message, changes a conversation, assigns, hands over or calls a
// tool. Every gate runs before the reservation, the reservation runs before
// any provider request, and each request is made at most once:
//   success          -> reported usage is charged (full hold if unreported)
//   definite 4xx     -> the hold is released (no processing happened)
//   timeout/5xx/etc. -> unknown: the full hold stays and nothing is retried
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { loadAiConfig } from '@/lib/ai/config';
import { buildConversationContext } from '@/lib/ai/context';
import { generateReply } from '@/lib/ai/generate';
import { AiError, type AiConfig, type AiUsage, type ChatMessage } from '@/lib/ai/types';

import { assertContactCanReceive } from '../consent';
import { clinicPolicyOptIn } from '../policy';
import { assertTestRecipient } from '../testing-mode';

import { budgetRefusal, finishAiAttempt, readAiBudgetStatus, REQUEST_KEY, reserveAiBudget, type AttemptOutcome } from './budget';
import { aiAssistDeployment, AI_ASSIST_FEATURES, loadAiAssistSettings, type AiAssistFeature, type AiExecution } from './config';
import {
  buildAssistPrompt, hasCustomerText, MAX_STAFF_TEXT, redactText, REWRITE_TONES, screenDraft, TRANSLATE_LANGUAGES,
  type RewriteTone, type TranslateLanguage,
} from './context';
import { loadApprovedKnowledge } from './knowledge';

type Environment = Record<string, string | undefined>;

export class AiAssistError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 403) {
    super(message);
    this.name = 'AiAssistError';
    this.code = code;
    this.status = status;
  }
}

export interface AssistRequest {
  conversationId: string;
  mode: AiAssistFeature;
  requestKey: string;
  text?: string;
  language?: TranslateLanguage;
  tone?: RewriteTone;
}

/** Validates the composer's request. The request key comes from the Idempotency-Key header. */
export function parseAssistRequest(body: unknown, requestKey: string | null): AssistRequest {
  const input = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const conversationId = typeof input.conversation_id === 'string' ? input.conversation_id.trim() : '';
  if (!conversationId) throw new AiAssistError('conversation_id_required', 'conversation_id is required.', 400);
  const mode = (input.mode ?? 'reply_suggestion') as AiAssistFeature;
  if (!AI_ASSIST_FEATURES.includes(mode)) throw new AiAssistError('ai_mode_invalid', 'Choose a reply suggestion, rewrite or translation.', 400);
  if (!requestKey || !REQUEST_KEY.test(requestKey)) {
    throw new AiAssistError('idempotency_key_required', 'Refresh the page and ask for the draft again.', 400);
  }
  const request: AssistRequest = { conversationId, mode, requestKey };
  if (mode !== 'reply_suggestion') {
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) throw new AiAssistError('ai_text_required', 'Type the message to rewrite or translate first.', 400);
    if (text.length > MAX_STAFF_TEXT) throw new AiAssistError('ai_input_too_large', `Keep the text under ${MAX_STAFF_TEXT} characters.`, 400);
    request.text = text;
  }
  if (mode === 'translate') {
    if (typeof input.language !== 'string' || !Object.hasOwn(TRANSLATE_LANGUAGES, input.language)) {
      throw new AiAssistError('ai_language_invalid', 'Choose English, Hindi or Telugu.', 400);
    }
    request.language = input.language as TranslateLanguage;
  }
  if (mode === 'rewrite' && input.tone !== undefined) {
    if (typeof input.tone !== 'string' || !Object.hasOwn(REWRITE_TONES, input.tone)) throw new AiAssistError('ai_tone_invalid', 'Choose a supported tone.', 400);
    request.tone = input.tone as RewriteTone;
  }
  return request;
}

export interface ProviderCall {
  config: AiConfig;
  systemPrompt: string;
  messages: ChatMessage[];
  timeoutMs: number;
  maxOutputTokens: number;
}
export type AssistExecutor = (call: ProviderCall) => Promise<{ text: string; usage: AiUsage | null }>;

/** The real adapters, through the existing provider-independent interface. No tools are ever offered. */
export const externalExecutor: AssistExecutor = (call) => generateReply(call);

/** Deterministic mocked execution: no provider request, synthetic usage, the same budget path. */
export function mockExecutor(mode: AiAssistFeature, staffText: string | undefined, language: TranslateLanguage | undefined, inputTokens: number): AssistExecutor {
  return async (call) => {
    const text = mode === 'reply_suggestion'
      ? '[Mock AI suggestion] Thank you for your message. Our team will check and reply shortly.'
      : mode === 'rewrite'
        ? `[Mock AI rewrite] ${redactText(staffText ?? '')}`
        : `[Mock AI translation to ${TRANSLATE_LANGUAGES[language ?? 'en']}] ${redactText(staffText ?? '')}`;
    const completionTokens = Math.min(call.maxOutputTokens, Math.ceil(text.length / 3));
    const promptTokens = Math.max(1, Math.ceil(inputTokens / 3));
    return { text, usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens } };
  };
}

const SUPPORTED_PROVIDERS = new Set(['openai', 'anthropic']);

function refusalStatus(code: string): number {
  if (code === 'ai_daily_budget_reached' || code === 'ai_monthly_budget_reached') return 429;
  if (code === 'ai_input_too_large') return 400;
  if (code === 'ai_request_refused') return 409;
  return 403;
}

/** A definite provider refusal (4xx other than 408) means no processing; everything else is unknown. */
export function classifyFailure(err: unknown): { outcome: AttemptOutcome; code: string } {
  if (err instanceof AiError) {
    if (err.code === 'empty_response') return { outcome: 'succeeded', code: 'empty_response' };
    const status = err.providerStatus;
    if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408) {
      return { outcome: 'released', code: err.code === 'invalid_key' || err.code === 'rate_limited' ? err.code : 'provider_refused' };
    }
    if (err.code === 'timeout') return { outcome: 'unknown', code: 'timeout' };
    return { outcome: 'unknown', code: typeof status === 'number' ? 'provider_error' : 'network_error' };
  }
  return { outcome: 'unknown', code: 'unexpected_error' };
}

const FAILURE_MESSAGES: Record<string, [number, string]> = {
  invalid_key: [502, 'The AI provider rejected the stored key. Nothing was sent. An admin must update the key.'],
  rate_limited: [503, 'The AI provider is rate limiting requests. Nothing was sent. Try again later.'],
  provider_refused: [502, 'The AI provider refused the request. Nothing was sent and no cost is held.'],
  empty_response: [502, 'The AI provider returned no draft. Nothing was sent. Its cost is recorded conservatively.'],
};
const UNKNOWN_MESSAGE = 'The AI provider did not confirm the result. Nothing was sent. The maximum cost stays reserved until the operator reconciles it, and the request is not repeated automatically.';

export interface AssistDeps {
  /** The caller's RLS-scoped client. */
  db: SupabaseClient;
  /** Service-role client for policy, budget, settings and knowledge. */
  admin: SupabaseClient;
  env?: Environment;
  /** Tests inject a provider; production chooses the mock or the external adapters from the deployment. */
  execute?: AssistExecutor;
}

export interface AssistResult {
  draft: string;
  mode: AiAssistFeature;
  execution: AiExecution;
  attemptId: string;
  provider: AiConfig['provider'];
  model: string;
  usage: AiUsage | null;
  settled: boolean;
}

export async function generateGuardedDraft(
  deps: AssistDeps, accountId: string, userId: string, request: AssistRequest,
): Promise<AssistResult> {
  const env = deps.env ?? process.env;
  const deployment = aiAssistDeployment(env);
  if (!deployment.enabled || !deployment.execution) {
    throw new AiAssistError('ai_assist_disabled', deployment.reason ?? 'AI assistance is not available.');
  }
  const execution = deployment.execution;
  // The clinic's own opt-in (manual testing mode restricts the effective policy on every SDC deployment).
  if (!(await clinicPolicyOptIn(deps.admin, accountId, 'externalAiEnabled'))) {
    throw new AiAssistError('external_ai_disabled', 'External AI providers are disabled for this clinic account.');
  }
  const settings = await loadAiAssistSettings(deps.admin, accountId);
  if (!settings) throw new AiAssistError('ai_assist_unavailable', 'AI assistance settings are unavailable. The operator must apply sdc_010.', 503);
  if (settings.paused) throw new AiAssistError('ai_assist_paused', 'AI assistance is paused for this clinic. An admin can resume it in AI settings.');
  if (!settings[request.mode]) throw new AiAssistError('ai_feature_disabled', 'This assistance feature is switched off in AI settings.');

  // RLS scopes the caller's client; the explicit account filter keeps isolation without relying on it.
  const { data: conversation, error: conversationError } = await deps.db
    .from('conversations')
    .select('id, contact:contacts(id, phone, name, email, company)')
    .eq('id', request.conversationId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (conversationError) throw new AiAssistError('conversation_unavailable', 'The conversation could not be loaded.', 500);
  const contact = conversation && (Array.isArray(conversation.contact) ? conversation.contact[0] : conversation.contact);
  if (!conversation || !contact) throw new AiAssistError('conversation_not_found', 'Conversation not found.', 404);
  // Development uses approved test contacts only; consent follows the messaging rules (KareOpsPolicyError).
  assertTestRecipient(contact.phone ?? '', env);
  await assertContactCanReceive(accountId, contact.id, { requireOptIn: true });

  let config: AiConfig | null;
  try {
    config = await loadAiConfig(deps.db, accountId);
  } catch {
    throw new AiAssistError('key_decrypt_failed', 'The stored AI key cannot be read. An admin must enter it again.', 400);
  }
  if (!config) throw new AiAssistError('ai_not_configured', 'AI is not configured or not active for this account.', 400);
  if (!SUPPORTED_PROVIDERS.has(config.provider)) {
    throw new AiAssistError('ai_provider_not_approved', 'Only an approved OpenAI or Anthropic model can draft replies here.', 400);
  }

  // Contact details never enter the prompt; the name and company are also redacted wherever staff or the
  // customer typed them (emails and numbers are redacted by pattern).
  const names = [contact.name, contact.company].filter((value): value is string => typeof value === 'string');
  let messages: ChatMessage[] = [];
  if (request.mode === 'reply_suggestion') {
    messages = await buildConversationContext(deps.db, request.conversationId, deployment.contextMessages);
    if (!hasCustomerText(messages)) throw new AiAssistError('no_messages', 'There is no customer text to reply to yet.', 400);
  }
  const knowledge = request.mode === 'reply_suggestion' ? await loadApprovedKnowledge(deps.admin, accountId) : [];
  const prompt = buildAssistPrompt({
    mode: request.mode, messages, staffText: request.text, language: request.language, tone: request.tone,
    persona: config.systemPrompt, knowledge, names,
  });

  const statuses = await readAiBudgetStatus(deps.admin, accountId);
  if (!statuses) throw new AiAssistError('ai_budget_unavailable', 'The AI budget is unavailable. The operator must apply sdc_010.', 503);
  const approval = statuses.find((row) => row.provider === config.provider);
  const reserveArgs = {
    accountId, provider: config.provider, model: config.model, requestKey: request.requestKey, feature: request.mode,
    execution, inputTokens: prompt.inputTokenEstimate, userId, conversationId: request.conversationId,
  };
  const precheck = budgetRefusal(approval, reserveArgs);
  if (!approval || precheck.code !== 'ai_request_refused') throw new AiAssistError(precheck.code, precheck.message, refusalStatus(precheck.code));
  const attemptId = await reserveAiBudget(deps.admin, reserveArgs);
  if (!attemptId) {
    const after = (await readAiBudgetStatus(deps.admin, accountId))?.find((row) => row.provider === config.provider);
    const refusal = budgetRefusal(after, reserveArgs);
    throw new AiAssistError(refusal.code, refusal.message, refusalStatus(refusal.code));
  }

  const execute = deps.execute ?? (execution === 'external'
    ? externalExecutor
    : mockExecutor(request.mode, request.text, request.language, prompt.inputTokenEstimate));
  let result: { text: string; usage: AiUsage | null };
  try {
    result = await execute({
      config, systemPrompt: prompt.systemPrompt, messages: prompt.messages,
      timeoutMs: deployment.timeoutMs, maxOutputTokens: approval.max_output_tokens,
    });
  } catch (err) {
    const { outcome, code } = classifyFailure(err);
    await finishAiAttempt(deps.admin, attemptId, accountId, outcome, null, code);
    if (outcome === 'unknown') throw new AiAssistError('ai_outcome_unknown', UNKNOWN_MESSAGE, 504);
    const known = code in FAILURE_MESSAGES ? code : 'provider_refused';
    const [status, message] = FAILURE_MESSAGES[known];
    throw new AiAssistError(`ai_${known}`, message, status);
  }

  const settled = await finishAiAttempt(deps.admin, attemptId, accountId, 'succeeded', result.usage, 'ok');
  const screened = screenDraft(result.text);
  if (!screened.ok) {
    throw new AiAssistError('ai_draft_withheld', screened.code === 'clinical_advice'
      ? 'The draft was withheld because it looked like clinical advice. Please reply personally.'
      : 'The draft was withheld by the safety check. Please reply personally.', 422);
  }
  return {
    draft: screened.draft, mode: request.mode, execution, attemptId, provider: config.provider, model: config.model,
    usage: result.usage, settled,
  };
}
