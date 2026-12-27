// ============================================================
// KareOps Connect (SDC Phase 9F) — signed bridge to Dental's booking service.
//
// POST <SDC_FLOW_DENTAL_ORIGIN>/api/integrations/connect/webhooks/flow-booking, signed exactly like the existing
// KareOps → Dental webhook (`X-Wacrm-Signature: t=<s>,v1=<HMAC-SHA256(t.body)>`) with the secret of this
// account's active Dental webhook endpoint (the one subscribed to `sdc.contact.inbound` whose origin is
// SDC_FLOW_DENTAL_ORIGIN). Dental verifies it against the clinic bound to the account, so no new shared secret
// exists and a request can never reach another host with that secret. Bounded at 6 s (Meta allows 10 s).
// Only the operation, the requester's name, the WhatsApp number Meta verified as the sender, the chosen
// dentist and time, and an opaque session reference cross the bridge.
// ============================================================

import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { decrypt } from '@/lib/whatsapp/encryption';
import { buildSignatureHeader } from '@/lib/webhooks/sign';
import type { DentalBooking, DentalOptions, DentalRequestResult, DentalSlot } from './appointment';

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

export const DENTAL_BRIDGE_PATH = '/api/integrations/connect/webhooks/flow-booking';
const TIMEOUT_MS = 6_000;

export function dentalFlowOrigin(env: Env = process.env): string | null {
  try {
    const url = new URL(String(env.SDC_FLOW_DENTAL_ORIGIN ?? ''));
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return (url.protocol === 'https:' || (local && url.protocol === 'http:')) && url.pathname === '/' && !url.search && !url.username ? url.origin : null;
  } catch {
    return null;
  }
}

async function bridgeSecret(db: SupabaseClient, accountId: string, origin: string): Promise<string | null> {
  const { data, error } = await db.from('webhook_endpoints').select('url, secret').eq('account_id', accountId).eq('is_active', true).contains('events', ['sdc.contact.inbound']);
  if (error) return null;
  const row = ((data as Row[] | null) ?? []).find(item => { try { return new URL(String(item.url)).origin === origin; } catch { return false; } });
  if (!row) return null;
  try { return decrypt(String(row.secret)); } catch { return null; }
}

export function sessionReference(sessionId: string): string {
  return createHash('sha256').update(`sdcf-session:${sessionId}`).digest('hex').slice(0, 32);
}

export function createDentalBooking(db: SupabaseClient, args: { accountId: string; sessionId: string; contactId: string; mobile: string | null; env?: Env; fetcher?: typeof fetch }): DentalBooking {
  const env = args.env ?? process.env;
  const fetcher = args.fetcher ?? fetch;
  const call = async (action: string, payload: Row): Promise<{ ok: boolean; status: number; data: Row | null; code: string | null }> => {
    const origin = dentalFlowOrigin(env);
    const secret = origin ? await bridgeSecret(db, args.accountId, origin) : null;
    if (!origin || !secret) return { ok: false, status: 0, data: null, code: 'bridge_unconfigured' };
    const body = JSON.stringify({ account_id: args.accountId, action, request_id: randomUUID(), sent_at: new Date().toISOString(), ...payload });
    try {
      const response = await fetcher(`${origin}${DENTAL_BRIDGE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wacrm-signature': buildSignatureHeader(body, secret, Math.floor(Date.now() / 1000)) },
        body, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), cache: 'no-store',
      });
      const json = await response.json().catch(() => null) as { data?: Row; code?: string } | null;
      return { ok: response.ok, status: response.status, data: json?.data ?? null, code: typeof json?.code === 'string' ? json.code : null };
    } catch {
      return { ok: false, status: 0, data: null, code: 'unreachable' };
    }
  };
  return {
    async options(): Promise<DentalOptions | null> {
      const result = await call('options', {});
      const dates = Array.isArray(result.data?.dates) ? (result.data!.dates as unknown[]).filter((d): d is string => typeof d === 'string') : null;
      return result.ok && dates ? { clinic_name: String(result.data?.clinic_name ?? 'the clinic'), dates } : null;
    },
    async slots(date: string): Promise<DentalSlot[] | null> {
      const result = await call('slots', { date });
      if (!result.ok || !Array.isArray(result.data?.slots)) return null;
      return (result.data!.slots as Row[]).map(slot => ({ dentist_id: String(slot.dentist_id ?? ''), dentist_name: String(slot.dentist_name ?? ''), start_at: String(slot.start_at ?? '') }));
    },
    async request(input): Promise<DentalRequestResult> {
      if (!args.mobile) return { error: 'invalid' };
      const result = await call('request', {
        session_ref: sessionReference(args.sessionId), contact_id: args.contactId, mobile: args.mobile,
        full_name: input.full_name, dentist_id: input.dentist_id, start_at: input.start_at,
        // Only reached after the requester ticked the form's consent box (appointment.ts parseExchange).
        consent: true,
      });
      if (result.ok && result.data?.status === 'pending') return { status: 'pending' };
      const known = ['slot_unavailable', 'booking_unavailable', 'duplicate', 'rate_limited', 'invalid'] as const;
      const code = known.find(item => item === result.code);
      return { error: code ?? 'unavailable' };
    },
  };
}
