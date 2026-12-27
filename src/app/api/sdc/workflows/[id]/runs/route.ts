// KareOps Connect (SDC Phase 9E) — GET /api/sdc/workflows/{automation id}/runs (agent+): the latest 50 runs with
// their status, version, skipped or failure reason and node history (ids and codes only, no message content).
import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('agent');
    const { id } = await params;
    if (!UUID.test(id)) return NextResponse.json({ error: 'Workflow not found.' }, { status: 404 });
    const { data, error } = await supabaseAdmin().from('sdc_workflow_runs')
      .select('id, version_id, contact_id, status, cursor, run_at, steps_executed, messages_sent, history, end_reason, created_at, updated_at, ended_at, version:sdc_workflow_versions(version), contact:contacts(name)')
      .eq('account_id', ctx.accountId).eq('automation_id', id).order('created_at', { ascending: false }).limit(50);
    if (error) return NextResponse.json({ error: 'Workflow runs are unavailable.' }, { status: 503 });
    return NextResponse.json({ runs: data ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}
