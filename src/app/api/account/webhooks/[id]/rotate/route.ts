// ============================================================
// KareOps Connect (SDC Phase 6A.1) — POST /api/account/webhooks/{id}/rotate
//
// Replace an endpoint's signing secret. The new secret is returned ONCE;
// the old one stops verifying immediately, so the receiver must be
// updated straight away. The stored (encrypted) secret is never read.
// Admin+ only, cookie session, account-scoped: a foreign id → 404.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { isUuid } from '@/lib/api/v1/pagination';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  WEBHOOK_PUBLIC_COLUMNS,
  generateWebhookSecret,
  serializeWebhookEndpoint,
} from '@/lib/webhooks/endpoints';

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('admin');
    const limit = checkRateLimit(`admin:webhookWrite:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    if (!isUuid(id)) return NextResponse.json({ error: 'Webhook not found.' }, { status: 404 });

    const secret = generateWebhookSecret();
    const { data, error } = await ctx.supabase
      .from('webhook_endpoints')
      .update({ secret: encrypt(secret) })
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .select(WEBHOOK_PUBLIC_COLUMNS)
      .maybeSingle();
    if (error) {
      console.error('[POST /api/account/webhooks/rotate] update failed');
      return NextResponse.json({ error: 'Could not rotate the signing secret.' }, { status: 500 });
    }
    if (!data) return NextResponse.json({ error: 'Webhook not found.' }, { status: 404 });
    return NextResponse.json({ webhook: serializeWebhookEndpoint(data as Record<string, unknown>), secret });
  } catch (err) {
    return toErrorResponse(err);
  }
}
