// ============================================================
// KareOps Connect (SDC Phase 9F) — Meta-native WhatsApp Flow definitions.
//
//   GET   admin+: definitions, recent sessions and readiness (no secrets).
//   POST  admin+: { flow_kind, meta_flow_id, cta, body_text } → a new draft version.
// The Flow itself is built and published in Meta's Flow Builder by the
// operator; Connect only records, syncs and gates its use.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { flowPrivateKeys } from '@/lib/sdc/meta-flows/crypto';
import { createDraft, expectedEndpointUri, FlowDefinitionError, listDefinitions } from '@/lib/sdc/meta-flows/definitions';
import { dentalFlowOrigin } from '@/lib/sdc/meta-flows/dental';
import { flowTokenSecret } from '@/lib/sdc/meta-flows/tokens';
import { hostedMetaFlows, outboundAvailability } from '@/lib/sdc/testing-mode';

function readiness(accountId: string) {
  let keys = 0;
  let keyError: string | null = null;
  try { keys = flowPrivateKeys().length; } catch { keyError = 'SDC_META_FLOW_PRIVATE_KEY is not a valid RSA private key (2048 bits or more).'; }
  return {
    switch_on: hostedMetaFlows(),
    sending_ready: outboundAvailability(accountId).metaFlows,
    private_keys: keys,
    private_key_error: keyError,
    token_secret: Boolean(flowTokenSecret()),
    dental_origin: dentalFlowOrigin(),
    endpoint_uri: expectedEndpointUri(),
  };
}

function flowDefinitionError(err: unknown) {
  if (err instanceof FlowDefinitionError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
  return toErrorResponse(err);
}

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    return NextResponse.json({ readiness: readiness(ctx.accountId), ...(await listDefinitions(supabaseAdmin(), ctx.accountId)) });
  } catch (err) {
    return flowDefinitionError(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = checkRateLimit(`sdc:meta-flows:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
    return NextResponse.json(await createDraft(supabaseAdmin(), ctx.accountId, ctx.userId, body), { status: 201 });
  } catch (err) {
    return flowDefinitionError(err);
  }
}
