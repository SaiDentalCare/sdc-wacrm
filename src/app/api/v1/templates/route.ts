// ============================================================
// GET /api/v1/templates — the account's synced WhatsApp templates
// (KareOps Connect, SDC Phase 4). Scope: `messages:send`, because the
// list exists only so a sender can pick, validate and render a template
// before sending it. Read-only; never contacts Meta.
//
// Response (200):
//   { "data": [ { name, language, category, status, header_type,
//                 header_has_variables, body_text, body_param_count,
//                 footer_text, has_dynamic_buttons, content_hash } ] }
// `content_hash` (SDC 9B.1): SHA-256 of the synced content, bound by Dental.
// `category` is lower-case (`utility` | `marketing` | `authentication`);
// `status` is the normalized Meta status (`APPROVED`, `PENDING`, …).
// `body_param_count` is -1 when the body uses named placeholders.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { fetchAccountTemplates } from '@/lib/settings/account-catalog';
import { serializeTemplate } from '@/lib/sdc/public-send-guards';

const MAX_TEMPLATES = 500;

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');
    let rows;
    try {
      rows = await fetchAccountTemplates(ctx.supabase, ctx.accountId);
    } catch {
      console.error('[api/v1/templates] read error');
      return fail('internal', 'Failed to read templates', 500);
    }
    return ok(rows.slice(0, MAX_TEMPLATES).map(serializeTemplate));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
