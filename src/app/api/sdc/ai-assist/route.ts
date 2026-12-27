// ============================================================
// KareOps Connect (SDC Phase 9G) — guarded AI assistance settings.
//
//   GET  any member: { sdc, availability } (the composer). Admins also get
//        the overview: deployment, configuration, operator approvals,
//        prices, usage, holds, remaining budget, knowledge and blockers.
//   PUT  admin+: { reply_suggestion?, rewrite?, translate?, paused? } as
//        booleans. paused=true is the clinic's emergency pause.
// The account always comes from the session. Pricing, caps and approvals
// are written only by the operator (sdc_ai_budget_approvals).
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { parseSettingsPatch, saveAiAssistSettings, unguardedAiBlocked } from '@/lib/sdc/ai-assist/config';
import { aiAssistAvailability, aiAssistOverview } from '@/lib/sdc/ai-assist/readiness';

const notSdc = () => NextResponse.json({ sdc: false }, { status: 404 });

export async function GET() {
  try {
    if (!unguardedAiBlocked()) return notSdc();
    const ctx = await getCurrentAccount();
    const admin = supabaseAdmin();
    const availability = await aiAssistAvailability(admin, ctx.accountId);
    if (!hasMinRole(ctx.role, 'admin')) return NextResponse.json({ sdc: true, availability });
    return NextResponse.json({ sdc: true, availability, overview: await aiAssistOverview(admin, ctx.accountId) });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    if (!unguardedAiBlocked()) return notSdc();
    const ctx = await requireRole('admin');
    const limit = checkRateLimit(`sdc-ai-assist:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const patch = parseSettingsPatch(await request.json().catch(() => null));
    if (!patch) {
      return NextResponse.json({ error: 'Send reply_suggestion, rewrite, translate or paused as true or false.', code: 'invalid_settings' }, { status: 400 });
    }
    const admin = supabaseAdmin();
    if (!(await saveAiAssistSettings(admin, ctx.accountId, ctx.userId, patch))) {
      return NextResponse.json({ error: 'The settings could not be saved. The operator must apply sdc_010.', code: 'ai_assist_unavailable' }, { status: 503 });
    }
    return NextResponse.json({ sdc: true, availability: await aiAssistAvailability(admin, ctx.accountId), overview: await aiAssistOverview(admin, ctx.accountId) });
  } catch (err) {
    return toErrorResponse(err);
  }
}
