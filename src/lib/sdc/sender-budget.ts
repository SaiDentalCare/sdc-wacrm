import { supabaseAdmin } from '@/lib/flows/admin-client';
import { KareOpsPolicyError } from './policy';
import type { HostedManualSender } from './testing-mode';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** INR rate-card scope for the first controlled live stage. The approved ceiling includes overage. */
export async function reserveLiveSender(sender: HostedManualSender, kind: string, digits: string): Promise<string> {
  if (!sender.requestKey || !/^91[6-9]\d{9}$/.test(digits)) {
    throw new KareOpsPolicyError('testing_message_not_allowed', 'Controlled live acceptance requires an approved Indian test number and a reserved request key.');
  }
  const { data, error } = await supabaseAdmin().rpc('sdc_reserve_sender_budget', {
    p_phone: sender.phoneNumberId, p_waba: sender.wabaId, p_account: sender.accountId,
    p_key: sender.requestKey, p_feature: kind === 'text' ? 'manual_text' : 'manual_media',
  });
  if (error || typeof data !== 'string' || !UUID.test(data)) {
    throw new KareOpsPolicyError('testing_message_not_allowed', 'The sender budget, operator approval or duplicate-send check refused this submission.');
  }
  return data;
}

/** Called only after the existing signature and phone/account checks. Never refunds on unverified pricing. */
export async function observeLiveSenderDelivery(
  accountId: string,
  phoneNumberId: string,
  status: { id: string; status: string; timestamp: string; biz_opaque_callback_data?: string; pricing?: { category?: string; billable?: boolean } },
) {
  if (status.status !== 'delivered' || !/^\d{10}$/.test(status.timestamp)) return;
  const id = status.biz_opaque_callback_data?.match(/^sdc8e:([a-f0-9-]+)$/)?.[1];
  if (!id || !UUID.test(id)) return;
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
