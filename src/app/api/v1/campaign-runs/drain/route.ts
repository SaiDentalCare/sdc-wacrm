// ============================================================
// POST /api/v1/campaign-runs/drain — KareOps Connect (SDC Phase 9H).
//
// The bounded, authenticated timer for guarded marketing campaigns: Dental's one-shot maintenance command
// (Hostinger cron) calls it, so scheduled campaigns start and running ones continue across idle shutdowns.
// One pass for the key's account: due campaigns start, then at most 10 recipients per running campaign, one
// send every 500 ms, stopping after 20 s. One dispatcher per account at a time; recovered claims are never
// resent. Auth: API key with `messages:send`.
// Response: 200 { started, start_refused, dispatched, submitted, skipped, failed, unknown, paused, completed, busy }.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { CAMPAIGN_LIMITS } from '@/lib/sdc/campaigns/model';
import { drainCampaigns } from '@/lib/sdc/campaigns/runtime';
import { marketingCampaignDeployment } from '@/lib/sdc/marketing-templates';

export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');
    const deployment = marketingCampaignDeployment();
    if (!deployment.enabled) return fail('marketing_campaigns_off', 'Marketing campaigns are off on this deployment.', 409);
    if (deployment.paused) return fail('marketing_campaigns_paused', 'Marketing campaigns are paused on this deployment.', 409);
    const result = await drainCampaigns(ctx.supabase, { accountId: ctx.accountId, deadline: Date.now() + CAMPAIGN_LIMITS.passDeadlineMs });
    return ok(result);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
