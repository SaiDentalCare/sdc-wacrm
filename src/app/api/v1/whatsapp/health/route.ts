// ============================================================
// GET /api/v1/whatsapp/health — does Meta still accept this account's
// WhatsApp access token? (KareOps Connect, SDC Phase 5.)
// Scope: `messages:send` (a sender needs to know before it submits).
// `?refresh=1` asks for a fresh check; the answer is cached per account
// (src/lib/sdc/meta-health.ts), so Meta sees at most one call a minute.
//
// `?acceptance=1` (SDC 8/9): hosted acceptance readiness and switches; no Meta call.
//
// Response (200):
//   { "data": { "status": "ok" | "auth_failed" | "not_configured" | "error" | "unavailable",
//               "meta_code": 190 | null, "meta_subcode": 463 | null,
//               "checked_at": "…", "cached": true, "message": "…" } }
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { getMetaHealth } from '@/lib/sdc/meta-health';
import { accountOutboundAvailability } from '@/lib/sdc/testing-mode';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');
    const refresh = new URL(request.url).searchParams.get('refresh') === '1';
    if (new URL(request.url).searchParams.get('acceptance') === '1') {
      const outbound = await accountOutboundAvailability(ctx.supabase, ctx.accountId);
      const budget = 'budget' in outbound ? outbound.budget : null;
      return ok({ hosted_test_send: outbound.enabled && Boolean(outbound.acceptanceMode), acceptance_mode: outbound.acceptanceMode,
        // SDC 9B.1/9B.2: whether staff-confirmed utility templates may use the approved sender (test, or budgeted live).
        utility_templates: outbound.enabled && outbound.utilityTemplates === true,
        live_utility_templates: outbound.enabled && outbound.liveUtilityTemplates === true,
        // SDC 9C/9D: Dental automation switches, each ready only with its own budget feature on the live sender.
        welcome_automation: outbound.enabled && outbound.welcomeAutomation === true,
        reminder_templates: outbound.enabled && outbound.reminderTemplates === true,
        // SDC 9E/9F: published workflow messages and Meta-native Flow forms, each behind its own switch and budget feature.
        workflow_automation: outbound.enabled && outbound.workflowAutomation === true,
        workflow_templates: outbound.enabled && outbound.workflowTemplates === true,
        meta_flows: outbound.enabled && outbound.metaFlows === true,
        // SDC 9B.2: the operator-approved INR ceilings and what remains (controlled live sender only).
        sender_budget: budget ? {
          currency: 'INR', service_ceiling_micros: budget.service_ceiling ?? null, template_ceiling_micros: budget.template_ceiling ?? null,
          daily_remaining_micros: Math.max(0, budget.daily_limit - budget.daily_used),
          monthly_remaining_micros: Math.max(0, budget.monthly_limit - budget.monthly_used),
          unresolved: budget.unresolved ?? 0, expires_at: budget.expires_at ?? null,
        } : null });
    }
    return ok(await getMetaHealth(ctx.supabase, ctx.accountId, { refresh }));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
