// ============================================================
// KareOps Connect (SDC Phase 6A.1) — /api/account/webhooks/{id}
//
//   PATCH  — update url / events / is_active (re-enabling clears the
//            failure streak, as in /api/v1/webhooks/{id}).
//   DELETE — remove the endpoint.
//
// Admin+ only, cookie session, account-scoped: a foreign id → 404.
// The signing secret is never returned here.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { isUuid } from '@/lib/api/v1/pagination';
import { normalizeEvents } from '@/lib/webhooks/events';
import { WEBHOOK_PUBLIC_COLUMNS, serializeWebhookEndpoint } from '@/lib/webhooks/endpoints';
import { checkAdminWebhookUrl } from '@/lib/sdc/webhook-admin';

type Params = { params: Promise<{ id: string }> };

const notFound = () => NextResponse.json({ error: 'Webhook not found.' }, { status: 404 });

export async function PATCH(request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('admin');
    const limit = checkRateLimit(`admin:webhookWrite:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    if (!isUuid(id)) return notFound();

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Request body must be a JSON object.' }, { status: 400 });
    }

    const updates: Record<string, unknown> = {};
    if ('url' in body) {
      const urlCheck = checkAdminWebhookUrl(body.url);
      if (!urlCheck.ok) return NextResponse.json({ error: urlCheck.message }, { status: 400 });
      updates.url = urlCheck.url;
    }
    if ('events' in body) {
      const events = normalizeEvents(body.events);
      if (!events) return NextResponse.json({ error: 'Choose at least one known event.' }, { status: 400 });
      updates.events = events;
    }
    if ('is_active' in body) {
      if (typeof body.is_active !== 'boolean') {
        return NextResponse.json({ error: "'is_active' must be a boolean." }, { status: 400 });
      }
      updates.is_active = body.is_active;
      if (body.is_active === true) updates.failure_count = 0;
    }
    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: 'Nothing to update.' }, { status: 400 });
    }

    const { data, error } = await ctx.supabase
      .from('webhook_endpoints')
      .update(updates)
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .select(WEBHOOK_PUBLIC_COLUMNS)
      .maybeSingle();
    if (error) {
      console.error('[PATCH /api/account/webhooks] update failed');
      return NextResponse.json({ error: 'Could not update the webhook.' }, { status: 500 });
    }
    if (!data) return notFound();
    return NextResponse.json({ webhook: serializeWebhookEndpoint(data as Record<string, unknown>) });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('admin');
    const limit = checkRateLimit(`admin:webhookWrite:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    if (!isUuid(id)) return notFound();

    const { data, error } = await ctx.supabase
      .from('webhook_endpoints')
      .delete()
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .select('id')
      .maybeSingle();
    if (error) {
      console.error('[DELETE /api/account/webhooks] delete failed');
      return NextResponse.json({ error: 'Could not delete the webhook.' }, { status: 500 });
    }
    if (!data) return notFound();
    return NextResponse.json({ id: data.id, deleted: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
