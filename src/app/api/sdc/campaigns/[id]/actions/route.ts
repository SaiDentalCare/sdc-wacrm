// ============================================================
// KareOps Connect (SDC Phase 9H) — campaign actions. POST { action, ... }.
//
//   preview   agent+   audience (eligible, exclusions by reason), template preview, maximum spend, blockers
//   pause     agent+   running or scheduled → paused (stops before the next recipient)
//   cancel    agent+   approved / scheduled / running / paused → cancelled; queued recipients never send; releases the hold
//   approve   admin+   { revision, template_content_hash, audience_hash, eligible_count, max_spend_micros }: exactly the
//                      reviewed preview; writes the recipient snapshot and binds the approval
//   schedule  admin+   { scheduled_at }: between one minute and seven days ahead
//   start     admin+   now (a live campaign first holds its maximum spend against the sender budget)
//   resume    admin+   paused → running (every start check again)
//   dispatch  admin+   one bounded send pass for this account now (the same pass Dental's maintenance runs)
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import type { AccountRole } from '@/lib/auth/roles';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { campaignErrorResponse, campaignsUnavailable, jsonBody } from '@/lib/sdc/campaigns/http';
import {
  approveCampaign, cancelCampaign, loadCampaign, pauseCampaign, previewCampaign, resumeCampaign, scheduleCampaign, startCampaign,
} from '@/lib/sdc/campaigns/lifecycle';
import { CAMPAIGN_LIMITS } from '@/lib/sdc/campaigns/model';
import { drainCampaigns } from '@/lib/sdc/campaigns/runtime';

export const maxDuration = 60;

const ROLES: Record<string, AccountRole> = {
  preview: 'agent', pause: 'agent', cancel: 'agent', approve: 'admin', schedule: 'admin', start: 'admin', resume: 'admin', dispatch: 'admin',
};

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const unavailable = campaignsUnavailable();
    if (unavailable) return unavailable;
    const body = ((await jsonBody(request)) ?? {}) as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action : '';
    const role = Object.hasOwn(ROLES, action) ? ROLES[action] : null;
    if (!role) return NextResponse.json({ error: 'Unknown campaign action.', code: 'bad_request' }, { status: 400 });
    const ctx = await requireRole(role);
    const limit = checkRateLimit(`sdc-campaigns:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const admin = supabaseAdmin();
    const id = (await params).id;
    switch (action) {
      case 'preview':
        return NextResponse.json({ preview: await previewCampaign(admin, ctx.accountId, id) });
      case 'approve': {
        const approval: Record<string, unknown> = { ...body };
        delete approval.action;
        return NextResponse.json({ campaign: await approveCampaign(admin, ctx.accountId, ctx.userId, id, approval) });
      }
      case 'schedule':
        return NextResponse.json({ campaign: await scheduleCampaign(admin, ctx.accountId, ctx.userId, id, body.scheduled_at) });
      case 'start':
        return NextResponse.json({ campaign: await startCampaign(admin, await loadCampaign(admin, ctx.accountId, id), `user:${ctx.userId}`) });
      case 'pause':
        return NextResponse.json({ campaign: await pauseCampaign(admin, ctx.accountId, ctx.userId, id) });
      case 'resume':
        return NextResponse.json({ campaign: await resumeCampaign(admin, ctx.accountId, ctx.userId, id) });
      case 'cancel':
        return NextResponse.json({ campaign: await cancelCampaign(admin, ctx.accountId, ctx.userId, id) });
      default: {
        await loadCampaign(admin, ctx.accountId, id);
        const result = await drainCampaigns(admin, { accountId: ctx.accountId, deadline: Date.now() + CAMPAIGN_LIMITS.passDeadlineMs });
        return NextResponse.json({ result });
      }
    }
  } catch (err) {
    return campaignErrorResponse(err);
  }
}
