// ============================================================
// KareOps Connect (SDC W3) — /api/kareops/policy
//
//   GET — the account's effective feature policy. Any member (the UI uses
//         it to hide disabled controls; the server enforces regardless).
//   PUT — change it. Admin or owner only. Body: any of
//         { marketing_enabled, outbound_media_enabled, external_ai_enabled }
//         as true, false, or null (null = follow the deployment default).
//
// Stored in sdc_account_policies through the service role; the account id
// always comes from the caller's session, never from the request.
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  getKareOpsPolicy,
  invalidateKareOpsPolicy,
  policyDefaults,
  type KareOpsPolicyRow,
} from '@/lib/sdc/policy';
import { generalAutomationEnabled, manualTestingMode, accountOutboundAvailability } from '@/lib/sdc/testing-mode';
import { freeOnlyMode } from '@/lib/sdc/free-only';
import { unguardedAiBlocked } from '@/lib/sdc/ai-assist/config';
import { aiAssistAvailability } from '@/lib/sdc/ai-assist/readiness';
import { marketingCampaignDeployment } from '@/lib/sdc/marketing-templates';

const FIELDS = ['marketing_enabled', 'outbound_media_enabled', 'external_ai_enabled'] as const;

function campaignsView() {
  const deployment = marketingCampaignDeployment();
  if (!deployment.sdc) return null;
  return { visible: deployment.enabled, execution: deployment.execution, paused: deployment.paused, reason: deployment.reason };
}

async function view(accountId: string) {
  invalidateKareOpsPolicy(accountId);
  const { data } = await supabaseAdmin()
    .from('sdc_account_policies')
    .select('marketing_enabled, outbound_media_enabled, external_ai_enabled, updated_at')
    .eq('account_id', accountId)
    .maybeSingle();
  const row = (data as KareOpsPolicyRow | null) ?? null;
  const effective = await getKareOpsPolicy(accountId);
  const defaults = policyDefaults();
  const testing = manualTestingMode();
  return {
    outbound_messaging: { ...await accountOutboundAvailability(supabaseAdmin(), accountId), serviceWindowOnly: freeOnlyMode() },
    // Deployment setting (read-only here). Only the last four digits of
    // each test number leave the server.
    manual_testing: {
      enabled: testing.enabled,
      recipients: [...testing.recipients].map((d) => `•••${d.slice(-4)}`),
    },
    // Deployment locks (KAREOPS_AUTOMATED_MESSAGING + KAREOPS_GENERAL_AUTOMATION), independent of testing mode.
    automated_messaging: { enabled: generalAutomationEnabled() && !testing.enabled },
    // SDC 9G: guarded AI draft features for the composer (the draft route re-checks budget and approval).
    ai_assist: unguardedAiBlocked() ? await aiAssistAvailability(supabaseAdmin(), accountId) : null,
    // SDC 9H: guarded marketing campaigns (the campaign routes re-check every gate).
    campaigns: campaignsView(),
    effective: {
      marketing_enabled: effective.marketingEnabled,
      outbound_media_enabled: effective.outboundMediaEnabled,
      external_ai_enabled: effective.externalAiEnabled,
    },
    overrides: {
      marketing_enabled: row?.marketing_enabled ?? null,
      outbound_media_enabled: row?.outbound_media_enabled ?? null,
      external_ai_enabled: row?.external_ai_enabled ?? null,
    },
    defaults: {
      marketing_enabled: defaults.marketingEnabled,
      outbound_media_enabled: defaults.outboundMediaEnabled,
      external_ai_enabled: defaults.externalAiEnabled,
    },
    updated_at: row?.updated_at ?? null,
  };
}

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const body = await view(ctx.accountId);
    return NextResponse.json({ ...body, can_manage: ctx.role === 'admin' || ctx.role === 'owner' });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = checkRateLimit(`admin:kareops-policy:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }
    const patch: Record<string, boolean | null> = {};
    for (const field of FIELDS) {
      if (!(field in body)) continue;
      const value = body[field];
      if (value !== null && typeof value !== 'boolean') {
        return NextResponse.json({ error: `'${field}' must be true, false or null` }, { status: 400 });
      }
      patch[field] = value;
    }
    if (Object.keys(patch).length === 0) {
      return NextResponse.json({ error: 'Nothing to change' }, { status: 400 });
    }

    const { error } = await supabaseAdmin()
      .from('sdc_account_policies')
      .upsert(
        { account_id: ctx.accountId, ...patch, updated_at: new Date().toISOString(), updated_by: ctx.userId },
        { onConflict: 'account_id' },
      );
    if (error) {
      console.error('[kareops] policy update failed:', error.code ?? 'unknown');
      return NextResponse.json({ error: 'The policy could not be saved. Nothing changed.' }, { status: 503 });
    }
    console.info('[kareops] policy changed', { account: ctx.accountId, by: ctx.userId, fields: Object.keys(patch) });
    return NextResponse.json({ ...(await view(ctx.accountId)), can_manage: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
