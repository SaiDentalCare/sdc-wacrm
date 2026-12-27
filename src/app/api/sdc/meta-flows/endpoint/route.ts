// ============================================================
// KareOps Connect (SDC Phase 9F) — the Meta WhatsApp Flows data endpoint.
//
//   POST /api/sdc/meta-flows/endpoint   (called by Meta only)
//
// Unauthenticated by design: Meta signs the body with the app secret
// (X-Hub-Signature-256) and encrypts it with the business's public key.
// Everything — switch, signature (432), decryption (421), session token
// (427), scope and replay — is decided in lib/sdc/meta-flows/endpoint.ts.
// Off (404) unless SDC_META_FLOWS=enabled on hosted development with a
// private key and a token secret configured. Nothing is logged from the
// request: it may carry patient-entered text.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/flows/admin-client';
import { handleFlowEndpoint } from '@/lib/sdc/meta-flows/endpoint';
import { readCappedBody } from '@/lib/whatsapp/webhook-body';

export const dynamic = 'force-dynamic';
export const maxDuration = 15;

const MAX_FLOW_BODY_BYTES = 64 * 1024;

export async function POST(request: Request) {
  const rawBody = await readCappedBody(request, MAX_FLOW_BODY_BYTES);
  if (rawBody === null) return NextResponse.json({ error: 'too_large' }, { status: 413 });
  try {
    const reply = await handleFlowEndpoint(supabaseAdmin(), { rawBody, signature: request.headers.get('x-hub-signature-256') });
    return new NextResponse(reply.body, { status: reply.status, headers: { 'Content-Type': reply.contentType, 'Cache-Control': 'no-store' } });
  } catch {
    // Fail closed without detail; Meta shows its generic error and may retry.
    return NextResponse.json({ error: 'unavailable' }, { status: 500 });
  }
}
