// ============================================================
// KareOps Connect (SDC Phase 9G) — approve knowledge base documents as
// non-clinical clinic knowledge for guarded drafts.
//
//   POST    admin+: { document_id, category } with category one of faq,
//           business_hours, services, booking_policy. Binds the approval to
//           the document's current content.
//   DELETE  admin+: { document_id } revokes the approval.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { unguardedAiBlocked } from '@/lib/sdc/ai-assist/config';
import { approveKnowledge, KNOWLEDGE_CATEGORIES, revokeKnowledge, type KnowledgeCategory } from '@/lib/sdc/ai-assist/knowledge';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const bad = (error: string, code: string, status = 400) => NextResponse.json({ error, code }, { status });

async function context(request: Request) {
  const ctx = await requireRole('admin');
  const limit = checkRateLimit(`sdc-ai-knowledge:${ctx.userId}`, RATE_LIMITS.adminAction);
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const documentId = typeof body?.document_id === 'string' && UUID.test(body.document_id) ? body.document_id : null;
  return { ctx, limit, body, documentId };
}

export async function POST(request: Request) {
  try {
    if (!unguardedAiBlocked()) return bad('Not available on this deployment.', 'not_sdc', 404);
    const { ctx, limit, body, documentId } = await context(request);
    if (!limit.success) return rateLimitResponse(limit);
    const category = body?.category;
    if (!documentId) return bad('document_id is required.', 'document_id_required');
    if (typeof category !== 'string' || !(KNOWLEDGE_CATEGORIES as readonly string[]).includes(category)) {
      return bad('Choose FAQ, business hours, services or booking policy.', 'category_invalid');
    }
    const result = await approveKnowledge(supabaseAdmin(), ctx.accountId, ctx.userId, documentId, category as KnowledgeCategory);
    if (result === 'not_found') return bad('Document not found.', 'document_not_found', 404);
    if (result === 'failed') return bad('The approval could not be saved. The operator must apply sdc_010.', 'ai_assist_unavailable', 503);
    return NextResponse.json({ approved: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(request: Request) {
  try {
    if (!unguardedAiBlocked()) return bad('Not available on this deployment.', 'not_sdc', 404);
    const { ctx, limit, documentId } = await context(request);
    if (!limit.success) return rateLimitResponse(limit);
    if (!documentId) return bad('document_id is required.', 'document_id_required');
    if (!(await revokeKnowledge(supabaseAdmin(), ctx.accountId, documentId))) {
      return bad('The approval could not be removed.', 'ai_assist_unavailable', 503);
    }
    return NextResponse.json({ revoked: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
