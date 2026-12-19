// ============================================================
// KareOps Connect (SDC Phase 6A.1) — /api/account/webhooks
//
//   GET  — list this account's webhook endpoints (secret-free columns).
//   POST — register an endpoint; the signing secret is returned ONCE.
//
// Dashboard twin of /api/v1/webhooks: cookie session instead of an API
// key, admin+ only (requireRole here, admin-only write RLS on the table).
// Only the encrypted secret is stored; neither route ever reads it back.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { encrypt } from '@/lib/whatsapp/encryption';
import { normalizeEvents } from '@/lib/webhooks/events';
import { MAX_CONSECUTIVE_FAILURES } from '@/lib/webhooks/deliver';
import {
  WEBHOOK_PUBLIC_COLUMNS,
  generateWebhookSecret,
  serializeWebhookEndpoint,
} from '@/lib/webhooks/endpoints';
import { checkAdminWebhookUrl } from '@/lib/sdc/webhook-admin';

const MAX_ENDPOINTS = 10;

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    const { data, error } = await ctx.supabase
      .from('webhook_endpoints')
      .select(WEBHOOK_PUBLIC_COLUMNS)
      .eq('account_id', ctx.accountId)
      .order('created_at', { ascending: false });
    if (error) {
      console.error('[GET /api/account/webhooks] list failed');
      return NextResponse.json({ error: 'Could not load webhooks.' }, { status: 500 });
    }
    return NextResponse.json({
      webhooks: (data ?? []).map((row) => serializeWebhookEndpoint(row as Record<string, unknown>)),
      maxConsecutiveFailures: MAX_CONSECUTIVE_FAILURES,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = checkRateLimit(`admin:webhookWrite:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Request body must be a JSON object.' }, { status: 400 });
    }
    const urlCheck = checkAdminWebhookUrl(body.url);
    if (!urlCheck.ok) return NextResponse.json({ error: urlCheck.message }, { status: 400 });
    const events = normalizeEvents(body.events);
    if (!events) {
      return NextResponse.json({ error: 'Choose at least one known event.' }, { status: 400 });
    }

    const { count, error: countError } = await ctx.supabase
      .from('webhook_endpoints')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', ctx.accountId);
    if (countError) {
      console.error('[POST /api/account/webhooks] count failed');
      return NextResponse.json({ error: 'Could not register the webhook.' }, { status: 500 });
    }
    if ((count ?? 0) >= MAX_ENDPOINTS) {
      return NextResponse.json(
        { error: `An account can register at most ${MAX_ENDPOINTS} webhook endpoints.` },
        { status: 400 },
      );
    }

    const secret = generateWebhookSecret();
    const { data, error } = await ctx.supabase
      .from('webhook_endpoints')
      .insert({
        account_id: ctx.accountId,
        created_by: ctx.userId,
        url: urlCheck.url,
        secret: encrypt(secret),
        events,
      })
      .select(WEBHOOK_PUBLIC_COLUMNS)
      .single();
    if (error || !data) {
      console.error('[POST /api/account/webhooks] insert failed');
      return NextResponse.json({ error: 'Could not register the webhook.' }, { status: 500 });
    }

    // The signing secret is shown exactly once; only ciphertext is stored.
    return NextResponse.json(
      { webhook: serializeWebhookEndpoint(data as Record<string, unknown>), secret },
      { status: 201 },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
