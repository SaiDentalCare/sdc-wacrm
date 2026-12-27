// ============================================================
// KareOps Connect (SDC Phase 9E) — /api/sdc/workflows/controls: the account's emergency pause.
//
//   GET  agent+: { runtime, paused, paused_at, reason }
//   PUT  admin+: { paused: boolean, reason? } — pausing cancels every queued and waiting run (they are not
//        resumed later: no backlog is sent after a pause). A run executing right now stops before its next
//        message (the runtime re-reads the pause immediately before every send).
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { cancelActiveRuns, workflowRuntimeEnabled } from '@/lib/sdc/workflows/runtime';

export async function GET() {
  try {
    const ctx = await requireRole('agent');
    const { data, error } = await supabaseAdmin().from('sdc_workflow_controls').select('paused, paused_at, reason').eq('account_id', ctx.accountId).maybeSingle();
    if (error) return NextResponse.json({ runtime: workflowRuntimeEnabled(), available: false });
    return NextResponse.json({ runtime: workflowRuntimeEnabled(), available: true, paused: data?.paused === true, paused_at: data?.paused_at ?? null, reason: data?.reason ?? null });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = checkRateLimit(`sdc:workflowPause:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (typeof body?.paused !== 'boolean') return NextResponse.json({ error: "'paused' must be true or false." }, { status: 400 });
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) || null : null;
    const now = new Date();
    const db = supabaseAdmin();
    const { error } = await db.from('sdc_workflow_controls').upsert({
      account_id: ctx.accountId, paused: body.paused, paused_at: body.paused ? now.toISOString() : null,
      paused_by: body.paused ? ctx.userId : null, reason: body.paused ? reason : null, updated_at: now.toISOString(),
    }, { onConflict: 'account_id' });
    if (error) return NextResponse.json({ error: 'The pause could not be saved. Nothing changed.' }, { status: 503 });
    const cancelled = body.paused ? await cancelActiveRuns(db, { accountId: ctx.accountId }, 'account_paused', now) : 0;
    return NextResponse.json({ paused: body.paused, cancelled });
  } catch (err) {
    return toErrorResponse(err);
  }
}
