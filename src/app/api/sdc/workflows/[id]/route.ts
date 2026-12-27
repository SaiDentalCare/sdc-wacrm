// ============================================================
// KareOps Connect (SDC Phase 9E) — /api/sdc/workflows/{automation id}
//
//   GET   agent+: published version, version history and draft validation.
//   POST  { action: "preview", sample }  agent+: dry run of the draft; no writes, no sends.
//         { action: "publish" | "retire" } admin+: lifecycle (see lib/sdc/workflows/publish.ts).
// Every query is scoped by the caller's account.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { WorkflowError, previewWorkflow, publishWorkflow, retireWorkflow, workflowState } from '@/lib/sdc/workflows/publish';
import { workflowRuntimeEnabled } from '@/lib/sdc/workflows/runtime';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function workflowError(err: unknown) {
  if (err instanceof WorkflowError) return NextResponse.json({ error: err.message, code: err.code, issues: err.issues }, { status: err.status });
  return toErrorResponse(err);
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('agent');
    const { id } = await params;
    if (!UUID.test(id)) return NextResponse.json({ error: 'Workflow not found.' }, { status: 404 });
    return NextResponse.json({ runtime: workflowRuntimeEnabled(), ...(await workflowState(supabaseAdmin(), ctx.accountId, id)) });
  } catch (err) {
    return workflowError(err);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const action = body?.action;
    const ctx = await requireRole(action === 'preview' ? 'agent' : 'admin');
    const { id } = await params;
    if (!UUID.test(id)) return NextResponse.json({ error: 'Workflow not found.' }, { status: 404 });
    const limit = checkRateLimit(`sdc:workflow:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const db = supabaseAdmin();
    if (action === 'preview') {
      const sample = body?.sample && typeof body.sample === 'object' ? body.sample as Record<string, unknown> : {};
      return NextResponse.json(await previewWorkflow(db, ctx.accountId, id, sample));
    }
    if (action === 'publish') return NextResponse.json(await publishWorkflow(db, ctx.accountId, ctx.userId, id));
    if (action === 'retire') return NextResponse.json(await retireWorkflow(db, ctx.accountId, id));
    return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
  } catch (err) {
    return workflowError(err);
  }
}
