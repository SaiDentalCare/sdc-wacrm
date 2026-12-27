// ============================================================
// KareOps Connect (SDC Phase 9F) — /api/sdc/meta-flows/{definition id}
//
//   POST admin+: { action: "sync" }    read-only Meta metadata refresh (simulated without a request)
//                { action: "publish" } draft → published (requires a fresh PUBLISHED sync on this endpoint URI)
//                { action: "retire" }  published/draft → retired; open sessions are cancelled
// Nothing here changes Meta: the operator publishes the Flow in Meta.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { FlowDefinitionError, publishDefinition, retireDefinition, syncDefinition } from '@/lib/sdc/meta-flows/definitions';

export const maxDuration = 30;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function flowDefinitionError(err: unknown) {
  if (err instanceof FlowDefinitionError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
  return toErrorResponse(err);
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('admin');
    const { id } = await params;
    if (!UUID.test(id)) return NextResponse.json({ error: 'Flow definition not found.' }, { status: 404 });
    const limit = checkRateLimit(`sdc:meta-flows:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const db = supabaseAdmin();
    if (body?.action === 'sync') return NextResponse.json(await syncDefinition(db, ctx.accountId, id));
    if (body?.action === 'publish') return NextResponse.json(await publishDefinition(db, ctx.accountId, id));
    if (body?.action === 'retire') return NextResponse.json(await retireDefinition(db, ctx.accountId, id));
    return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
  } catch (err) {
    return flowDefinitionError(err);
  }
}
