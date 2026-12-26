// ============================================================
// GET /api/v1/whatsapp/health — does Meta still accept this account's
// WhatsApp access token? (KareOps Connect, SDC Phase 5.)
// Scope: `messages:send` (a sender needs to know before it submits).
// `?refresh=1` asks for a fresh check; the answer is cached per account
// (src/lib/sdc/meta-health.ts), so Meta sees at most one call a minute.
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
      return ok({ hosted_test_send: outbound.enabled && Boolean(outbound.acceptanceMode), acceptance_mode: outbound.acceptanceMode,
        // SDC 9B.1: whether staff-confirmed utility templates may use the Meta test sender.
        utility_templates: outbound.enabled && outbound.utilityTemplates === true });
    }
    return ok(await getMetaHealth(ctx.supabase, ctx.accountId, { refresh }));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
