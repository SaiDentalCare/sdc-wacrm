import { supabaseAdmin } from '@/lib/flows/admin-client';
import { KareOpsPolicyError } from './policy';
import type { HostedManualSender } from './testing-mode';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/**
 * Budget features (sdc_007, sdc_009, sdc_011). Templates reserve the separate operator-approved template ceiling;
 * `marketing_template` reserves only from a running campaign's budget hold (sdc_reserve_campaign_send).
 */
export type SenderBudgetFeature = 'manual_text' | 'manual_media' | 'utility_template' | 'welcome' | 'reminder'
  | 'automation' | 'automation_template' | 'meta_flow' | 'marketing_template';
export const TEMPLATE_BUDGET_FEATURES: ReadonlySet<SenderBudgetFeature> = new Set(['utility_template', 'reminder', 'automation_template']);

/** Which approved feature a live submission draws on. Automated sources never share a manual feature. */
export function senderBudgetFeature(source: HostedManualSender['source'], kind: string): SenderBudgetFeature {
  if (source === 'welcome') return 'welcome';
  if (source === 'reminder') return 'reminder';
  // SDC 9E/9F (sdc_009): workflows and Flow messages never draw on a manual feature.
  if (source === 'workflow') return kind === 'template' ? 'automation_template' : 'automation';
  if (source === 'flow') return 'meta_flow';
  // SDC 9H: campaign recipients never draw on a manual or automation feature.
  if (source === 'campaign') return 'marketing_template';
  if (kind === 'template') return 'utility_template';
  return kind === 'text' ? 'manual_text' : 'manual_media';
}

/** INR rate-card scope for the controlled live stage. The approved ceiling includes overage. */
export async function reserveLiveSender(sender: HostedManualSender, kind: string, digits: string): Promise<string> {
  if (!sender.requestKey || !/^91[6-9]\d{9}$/.test(digits)) {
    throw new KareOpsPolicyError('testing_message_not_allowed', 'Controlled live acceptance requires an approved Indian test number and a reserved request key.');
  }
  const campaign = sender.source === 'campaign';
  if (campaign && (kind !== 'template' || !sender.campaignId || !UUID.test(sender.campaignId))) {
    throw new KareOpsPolicyError('testing_message_not_allowed', 'A campaign submission needs its running campaign. Nothing was sent.');
  }
  const { data, error } = campaign
    ? await supabaseAdmin().rpc('sdc_reserve_campaign_send', {
        p_phone: sender.phoneNumberId, p_waba: sender.wabaId, p_account: sender.accountId,
        p_key: sender.requestKey, p_campaign: sender.campaignId,
      })
    : await supabaseAdmin().rpc('sdc_reserve_sender_budget', {
        p_phone: sender.phoneNumberId, p_waba: sender.wabaId, p_account: sender.accountId,
        p_key: sender.requestKey, p_feature: senderBudgetFeature(sender.source, kind),
      });
  if (error || typeof data !== 'string' || !UUID.test(data)) {
    throw new KareOpsPolicyError('testing_message_not_allowed', 'The sender budget, operator approval or duplicate-send check refused this submission.');
  }
  return data;
}

/**
 * Settles the outcome of one live submission. 2xx with a message id: links the attempt (the hold stays
 * until delivery reconciliation or operator settlement). A definite 4xx refusal: no message exists, the hold
 * is released. Anything else (timeout, 5xx, unreadable body) is unknown and keeps the full hold.
 * Best effort: a failed write never turns a refusal into a send or releases a hold.
 */
export async function recordLiveSubmission(sender: HostedManualSender, attemptId: string, outcome: { status: number; messageId?: string | null }) {
  const db = supabaseAdmin();
  try {
    if (outcome.status >= 200 && outcome.status < 300 && typeof outcome.messageId === 'string' && outcome.messageId.startsWith('wamid.')) {
      await db.rpc('sdc_accept_sender_attempt', { p_id: attemptId, p_phone: sender.phoneNumberId, p_account: sender.accountId, p_message: outcome.messageId });
    } else if (outcome.status >= 400 && outcome.status < 500 && outcome.status !== 408) {
      await db.rpc('sdc_release_sender_attempt', { p_id: attemptId, p_phone: sender.phoneNumberId, p_account: sender.accountId });
    }
  } catch {
    console.warn('[sdc] sender budget acceptance record unavailable');
  }
}

type StatusPayload = { id: string; status: string; timestamp: string; biz_opaque_callback_data?: string; pricing?: { category?: string; billable?: boolean } };

/** Called only after the existing signature and phone/account checks. Never refunds on unverified pricing. */
export async function observeLiveSenderDelivery(accountId: string, phoneNumberId: string, status: StatusPayload) {
  const id = status.biz_opaque_callback_data?.match(/^sdc8e:([a-f0-9-]+)$/)?.[1];
  if (!id || !UUID.test(id)) return;
  if (status.status === 'failed' && typeof status.id === 'string') {
    // Recorded for the operator; the hold stays (Meta may still bill an attempted template).
    const { error } = await supabaseAdmin().rpc('sdc_observe_sender_failure', { p_id: id, p_phone: phoneNumberId, p_account: accountId, p_message: status.id });
    if (error) console.warn('[sdc] sender budget reconciliation unavailable');
    return;
  }
  if (status.status !== 'delivered' || !/^\d{10}$/.test(status.timestamp)) return;
  const { error } = await supabaseAdmin().rpc('sdc_observe_sender_delivery', {
    p_id: id, p_phone: phoneNumberId, p_account: accountId, p_message: status.id,
    p_delivered_at: new Date(Number(status.timestamp) * 1000).toISOString(),
    p_category: typeof status.pricing?.category === 'string' ? status.pricing.category : null,
    p_billable: typeof status.pricing?.billable === 'boolean' ? status.pricing.billable : null,
  });
  if (error) console.warn('[sdc] sender budget reconciliation unavailable');
}

export async function readLiveSenderBudget(phoneNumberId: string, accountId: string) {
  const { data, error } = await supabaseAdmin().rpc('sdc_sender_budget_usage', { p_phone: phoneNumberId, p_account: accountId });
  if (error || !Array.isArray(data)) return null;
  return data[0] ?? null;
}

export type SenderBudgetState = 'reserved' | 'accepted' | 'delivered' | 'failed' | 'released' | 'settled';
export interface SenderBudgetView {
  state: SenderBudgetState;
  feature: string;
  currency: 'INR';
  reserved_micros: number;
  settled_micros: number | null;
  rate_card_ref: string;
}

interface AttemptRow {
  feature: string; reserved_micros: number | string; settled_micros: number | string | null; rate_card_ref: string;
  accepted_at: string | null; delivered_at: string | null; failed_at: string | null; released_at: string | null;
}

/** Cost evidence for one request key. `reserved` without acceptance is shown as unknown by the caller when its send outcome is. */
export function senderBudgetView(row: AttemptRow | null): SenderBudgetView | null {
  if (!row) return null;
  const state: SenderBudgetState = row.released_at ? 'released' : row.settled_micros != null ? 'settled'
    : row.delivered_at ? 'delivered' : row.failed_at ? 'failed' : row.accepted_at ? 'accepted' : 'reserved';
  return {
    state, feature: row.feature, currency: 'INR', reserved_micros: Number(row.reserved_micros),
    settled_micros: row.settled_micros == null ? null : Number(row.settled_micros), rate_card_ref: row.rate_card_ref,
  };
}

/** Read-only. Scoped by sender, account and request key; null when nothing was reserved. */
export async function readSenderAttempt(phoneNumberId: string, accountId: string, requestKey: string): Promise<SenderBudgetView | null> {
  try {
    const { data, error } = await supabaseAdmin().from('sdc_sender_budget_attempts')
      .select('feature,reserved_micros,settled_micros,rate_card_ref,accepted_at,delivered_at,failed_at,released_at')
      .eq('phone_number_id', phoneNumberId).eq('account_id', accountId).eq('request_key', requestKey).maybeSingle();
    return error ? null : senderBudgetView(data as AttemptRow | null);
  } catch {
    return null;
  }
}
