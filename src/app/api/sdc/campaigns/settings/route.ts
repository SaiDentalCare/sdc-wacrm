// ============================================================
// KareOps Connect (SDC Phase 9H) — campaign settings. PUT admin+:
//   { paused?: boolean }            the clinic's emergency pause: no campaign dispatches while true
//   { segment_tag_ids?: uuid[] }    tags approved as non-clinical marketing segments (names naming
//                                   treatment or health information are refused)
//   { frequency_days?: 1..30 }      at most one campaign message per contact and number in this window
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { campaignErrorResponse, campaignsUnavailable, jsonBody } from '@/lib/sdc/campaigns/http';
import { saveCampaignSettings } from '@/lib/sdc/campaigns/lifecycle';

export async function PUT(request: Request) {
  try {
    const unavailable = campaignsUnavailable();
    if (unavailable) return unavailable;
    const ctx = await requireRole('admin');
    const limit = checkRateLimit(`sdc-campaigns:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    return NextResponse.json({ settings: await saveCampaignSettings(supabaseAdmin(), ctx.accountId, ctx.userId, await jsonBody(request)) });
  } catch (err) {
    return campaignErrorResponse(err);
  }
}
