// ============================================================
// KareOps Connect (SDC Phase 9H) — one campaign.
//
//   GET     any member: { campaign, progress, budget } — counts by state and reason, and the live budget
//           (held, reserved, settled, remaining). No recipient contact data.
//   PUT     agent+: edit a draft, approved or scheduled campaign. A new revision; the approval is cleared.
//   DELETE  agent+: delete a draft.
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentAccount, requireRole } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { campaignErrorResponse, campaignsUnavailable, jsonBody } from '@/lib/sdc/campaigns/http';
import { campaignBudget, campaignProgress, deleteDraft, editCampaign, loadCampaign } from '@/lib/sdc/campaigns/lifecycle';

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const unavailable = campaignsUnavailable();
    if (unavailable) return unavailable;
    const ctx = await getCurrentAccount();
    const admin = supabaseAdmin();
    const campaign = await loadCampaign(admin, ctx.accountId, (await params).id);
    const [progress, budget] = await Promise.all([campaignProgress(admin, campaign), campaignBudget(admin, campaign)]);
    return NextResponse.json({ campaign, progress, budget });
  } catch (err) {
    return campaignErrorResponse(err);
  }
}

export async function PUT(request: Request, { params }: Params) {
  try {
    const unavailable = campaignsUnavailable();
    if (unavailable) return unavailable;
    const ctx = await requireRole('agent');
    const limit = checkRateLimit(`sdc-campaigns:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const campaign = await editCampaign(supabaseAdmin(), ctx.accountId, ctx.userId, (await params).id, await jsonBody(request));
    return NextResponse.json({ campaign });
  } catch (err) {
    return campaignErrorResponse(err);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    const unavailable = campaignsUnavailable();
    if (unavailable) return unavailable;
    const ctx = await requireRole('agent');
    await deleteDraft(supabaseAdmin(), ctx.accountId, (await params).id);
    return NextResponse.json({ deleted: true });
  } catch (err) {
    return campaignErrorResponse(err);
  }
}
