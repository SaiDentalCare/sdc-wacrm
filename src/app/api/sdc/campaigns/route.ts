// ============================================================
// KareOps Connect (SDC Phase 9H) — guarded marketing campaigns.
//
//   GET   any member: { sdc, deployment, settings, campaigns, templates, segments, role } — the campaign list,
//         the allowlisted synced MARKETING templates and the admin-approved segments (tag ids and names).
//   POST  agent+: create a draft { name, template_name, template_language, variables[], audience, spend_limit_micros }.
//         The template's synced content hash is bound by the server, never taken from the request.
// The account always comes from the session. Campaign tables are service-role only (sdc_011).
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentAccount, requireRole } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { campaignErrorResponse, campaignsUnavailable, jsonBody } from '@/lib/sdc/campaigns/http';
import { createCampaign, listCampaigns, loadCampaignSettings } from '@/lib/sdc/campaigns/lifecycle';
import { isClinicalTagName } from '@/lib/sdc/campaigns/model';
import { marketingCampaignDeployment } from '@/lib/sdc/marketing-templates';
import { clinicPolicyOptIn } from '@/lib/sdc/policy';

export async function GET() {
  try {
    const unavailable = campaignsUnavailable();
    if (unavailable) return unavailable;
    const ctx = await getCurrentAccount();
    const admin = supabaseAdmin();
    const deployment = marketingCampaignDeployment();
    const [settings, campaigns, clinicOptIn, templates, tags] = await Promise.all([
      loadCampaignSettings(admin, ctx.accountId),
      listCampaigns(admin, ctx.accountId).catch(() => null),
      clinicPolicyOptIn(admin, ctx.accountId, 'marketingEnabled'),
      admin.from('message_templates').select('name, language, category, status, body_text').eq('account_id', ctx.accountId)
        .then(({ data }) => ((data ?? []) as { name: string; language: string; category: string | null; status: string | null; body_text: string | null }[])),
      admin.from('tags').select('id, name').eq('account_id', ctx.accountId).then(({ data }) => ((data ?? []) as { id: string; name: string }[])),
    ]);
    const approved = new Set(settings?.segment_tag_ids ?? []);
    return NextResponse.json({
      sdc: true,
      role: ctx.role,
      can_edit: hasMinRole(ctx.role, 'agent'),
      can_manage: hasMinRole(ctx.role, 'admin'),
      deployment: { enabled: deployment.enabled, execution: deployment.execution, paused: deployment.paused, reason: deployment.reason },
      clinic_opt_in: clinicOptIn,
      available: Boolean(settings && campaigns),
      settings,
      campaigns: campaigns ?? [],
      templates: templates.filter((row) => String(row.category ?? '').toLowerCase() === 'marketing').map((row) => ({
        name: row.name, language: row.language, status: row.status, body: row.body_text,
        allowlisted: deployment.allowlist.has(`${row.name}:${row.language}`),
      })),
      segments: tags.filter((tag) => approved.has(tag.id)),
      // Admins choose segments; a tag naming treatment or health information can never be one.
      tags: hasMinRole(ctx.role, 'admin') ? tags.map((tag) => ({ ...tag, clinical: isClinicalTagName(tag.name) })) : [],
    });
  } catch (err) {
    return campaignErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const unavailable = campaignsUnavailable();
    if (unavailable) return unavailable;
    const ctx = await requireRole('agent');
    const limit = checkRateLimit(`sdc-campaigns:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const campaign = await createCampaign(supabaseAdmin(), ctx.accountId, ctx.userId, await jsonBody(request));
    return NextResponse.json({ campaign }, { status: 201 });
  } catch (err) {
    return campaignErrorResponse(err);
  }
}
