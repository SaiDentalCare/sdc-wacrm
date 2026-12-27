// ============================================================
// POST /api/v1/workflow-runs/drain — KareOps Connect (SDC Phase 9E).
//
// The bounded, authenticated timer for durable workflow steps: Dental's one-shot maintenance command
// (Hostinger cron) calls it, so a delayed step survives idle shutdowns on both hosts. Claims at most 10 due
// runs of the key's account (fenced leases; expired leases are recovered, never resent) and stops after 20 s.
// Auth: API key with `messages:send`. Response: 200 { claimed, completed, waiting, failed, unknown, cancelled, deferred }.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { drainRuns, workflowRuntimeEnabled } from '@/lib/sdc/workflows/runtime';

export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');
    if (!workflowRuntimeEnabled()) return fail('workflow_automation_off', 'Workflow automation is off on this deployment.', 409);
    const result = await drainRuns(ctx.supabase, { accountId: ctx.accountId, limit: 10, deadline: Date.now() + 20_000 });
    return ok(result);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
