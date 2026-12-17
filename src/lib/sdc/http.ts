// KareOps Connect — map a policy/consent refusal onto the two response
// shapes WACRM routes use. Returns null for any other error.

import { NextResponse } from 'next/server';

import { KareOpsPolicyError } from './policy';

/** Dashboard routes: `{ error, code }`. */
export function kareOpsDashboardResponse(err: unknown): NextResponse | null {
  if (!(err instanceof KareOpsPolicyError)) return null;
  return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
}

/** Public API (v1) routes: `{ error: { code, message } }`. */
export function kareOpsApiResponse(err: unknown): NextResponse | null {
  if (!(err instanceof KareOpsPolicyError)) return null;
  return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: err.status });
}
