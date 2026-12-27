// KareOps Connect (SDC Phase 9H) — shared response mapping for the campaign routes. Messages only: never a
// contact, phone number or template value.
import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { ConsentEvidenceError } from '@/lib/sdc/consent';
import { marketingCampaignDeployment } from '@/lib/sdc/marketing-templates';
import { KareOpsPolicyError } from '@/lib/sdc/policy';

import { CampaignError } from './model';

/** Campaigns exist only on SDC deployments; elsewhere the routes answer 404 like an unknown path. */
export const campaignsUnavailable = () => (marketingCampaignDeployment().sdc ? null : NextResponse.json({ sdc: false }, { status: 404 }));

export function campaignErrorResponse(err: unknown): NextResponse {
  if (err instanceof CampaignError || err instanceof KareOpsPolicyError) {
    return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
  }
  if (err instanceof ConsentEvidenceError) return NextResponse.json({ error: err.message, code: 'opt_in_evidence_required' }, { status: 422 });
  return toErrorResponse(err);
}

export async function jsonBody(request: Request): Promise<unknown> {
  return request.json().catch(() => null);
}
