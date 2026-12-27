// ============================================================
// KareOps Connect (SDC Phase 9F) — WhatsApp Flows data endpoint.
//
// Order of checks (each refusal happens before any Dental call):
//   1. SDC_META_FLOWS on (hosted development) and keys configured, else 404.
//   2. X-Hub-Signature-256 over the raw body with a configured Meta app secret, else 432.
//   3. Decryption with the configured private key(s), else 421 (Meta re-fetches the public key).
//   4. `ping` health check → {"data":{"status":"active"}}.
//   5. The flow token: well formed, signed, unexpired, and its stored session (same hash, account, contact,
//      a live status, a still-published definition, the account still in the acceptance scope), else 427.
//   6. Error notifications are recorded and acknowledged.
//   7. The exchange must be a supported screen, action and field set (appointment.ts).
//   8. Replay protection: a session submits once. The identical submit is answered again with SUCCESS; any
//      other exchange after submission answers 427. Every request is recorded by its digest only.
// Responses are encrypted with the request's key and flipped IV. Nothing is logged but codes.
// ============================================================

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { verifyMetaWebhookSignature } from '@/lib/whatsapp/webhook-signature';
import { hostedMetaFlows, outboundAvailability } from '@/lib/sdc/testing-mode';
import { FlowCryptoError, decryptFlowRequest, encryptFlowResponse, flowPrivateKeys } from './crypto';
import { flowTokenHash, flowTokenSecret, flowTokenValid, parseFlowToken } from './tokens';
import { appointmentExchange, parseExchange, type DentalBooking } from './appointment';
import { createDentalBooking } from './dental';

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

export interface EndpointReply { status: number; body: string; contentType: 'text/plain' | 'application/json' }

const json = (status: number, value: unknown): EndpointReply => ({ status, body: JSON.stringify(value), contentType: 'application/json' });
const MAX_SEQ = 200;
const LIVE = ['issued', 'active'];

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value as Row).sort().map(key => [key, canonical((value as Row)[key])]));
  return value;
}
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

function indianMobile(phone: unknown): string | null {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return /^91[6-9]\d{9}$/.test(digits) ? digits.slice(2) : null;
}

export async function loadLiveSession(db: SupabaseClient, token: unknown, env: Env, now: Date): Promise<Row | null> {
  const secret = flowTokenSecret(env);
  const parsed = parseFlowToken(token);
  if (!secret || !parsed) return null;
  const { data } = await db.from('sdc_meta_flow_sessions')
    .select('id, account_id, definition_id, contact_id, conversation_id, token_hash, status, screen, seq, expires_at, submitted_at')
    .eq('id', parsed.sessionId).maybeSingle();
  const session = data as Row | null;
  if (!session || session.token_hash !== flowTokenHash(String(token)) || Date.parse(String(session.expires_at)) <= now.getTime() ||
      !flowTokenValid(String(token), { sessionId: String(session.id), accountId: String(session.account_id), contactId: String(session.contact_id) }, secret, now)) {
    return null;
  }
  return session;
}

async function record(db: SupabaseClient, session: Row, kind: string, action: string | null, screen: string | null, requestDigest: string, outcome: string, code: string | null) {
  await db.from('sdc_meta_flow_responses').upsert({
    account_id: session.account_id, session_id: session.id, kind, action, screen: screen && /^[A-Z][A-Z_]{0,39}$/.test(screen) ? screen : null,
    request_digest: requestDigest, outcome: outcome.slice(0, 40), code: code ? code.slice(0, 60) : null,
  }, { onConflict: 'session_id,kind,request_digest', ignoreDuplicates: true });
}

export async function handleFlowEndpoint(db: SupabaseClient, args: {
  rawBody: string; signature: string | null; env?: Env; now?: Date; dental?: (session: Row, mobile: string | null) => DentalBooking;
}): Promise<EndpointReply> {
  const env = args.env ?? process.env;
  const now = args.now ?? new Date();
  const keys = flowPrivateKeys(env);
  if (!hostedMetaFlows(env) || !keys.length || !flowTokenSecret(env)) return json(404, { error: 'not_found' });
  if (!verifyMetaWebhookSignature(args.rawBody, args.signature)) return json(432, { error: 'signature' });

  let body: unknown;
  try { body = JSON.parse(args.rawBody); } catch { return json(421, { error: 'undecryptable' }); }
  let request;
  try { request = decryptFlowRequest(body, keys); } catch (err) {
    if (err instanceof FlowCryptoError) return json(421, { error: 'undecryptable' });
    throw err;
  }
  const { payload, aesKey, iv } = request;
  const reply = (value: unknown): EndpointReply => ({ status: 200, body: encryptFlowResponse(value, aesKey, iv), contentType: 'text/plain' });
  if (payload.action === 'ping') return reply({ data: { status: 'active' } });

  const session = await loadLiveSession(db, payload.flow_token, env, now);
  const gone = (code: string) => json(427, { error_msg: code === 'submitted' ? 'This request was already sent. The clinic will contact you.' : 'This form has expired. Ask the clinic to send a new one.' });
  if (!session) return gone('invalid');
  const accountId = String(session.account_id);
  const { data: definition } = await db.from('sdc_meta_flow_definitions').select('id, status, flow_kind').eq('id', String(session.definition_id)).eq('account_id', accountId).maybeSingle();
  if (!definition || (definition as Row).status !== 'published' || !outboundAvailability(accountId, env).metaFlows) {
    await record(db, session, 'data_exchange', null, null, digest(payload), 'refused', 'session_out_of_scope');
    return gone('invalid');
  }

  const data = payload.data && typeof payload.data === 'object' ? payload.data as Row : {};
  const requestDigest = digest({ action: payload.action, screen: payload.screen ?? null, data });
  if (typeof data.error === 'string') {
    await record(db, session, 'error_notification', null, typeof payload.screen === 'string' ? payload.screen : null, requestDigest, 'acknowledged', String(data.error).slice(0, 60));
    return reply({ data: { acknowledged: true } });
  }

  const action = typeof payload.action === 'string' ? payload.action : '';
  const actionValue = ['INIT', 'data_exchange', 'BACK'].includes(action) ? action : null;
  const exchange = parseExchange(payload.action, payload.screen, payload.data);
  if (!LIVE.includes(String(session.status))) {
    // Submitted: only the identical submit is answered again (Meta retried); everything else is closed.
    if (session.status === 'submitted' && exchange?.kind === 'submit') {
      const { data: prior } = await db.from('sdc_meta_flow_responses').select('id').eq('session_id', String(session.id))
        .eq('kind', 'data_exchange').eq('request_digest', requestDigest).eq('outcome', 'submitted').maybeSingle();
      if (prior) return reply({ screen: 'SUCCESS', data: { extension_message_response: { params: { flow_token: payload.flow_token, request: 'appointment', status: 'pending' } } } });
    }
    return gone(session.status === 'submitted' || session.status === 'completed' ? 'submitted' : 'invalid');
  }
  if (Number(session.seq) >= MAX_SEQ) return gone('invalid');
  if (!exchange) {
    await record(db, session, 'data_exchange', actionValue, typeof payload.screen === 'string' ? payload.screen : null, requestDigest, 'refused', 'invalid_exchange');
    return reply({ screen: 'APPOINTMENT', data: { clinic_name: 'the clinic', dates: [], error_message: 'Something went wrong. Close the form and ask the clinic to send it again.' } });
  }

  const { data: contact } = await db.from('contacts').select('phone').eq('id', String(session.contact_id)).eq('account_id', accountId).maybeSingle();
  const mobile = indianMobile((contact as Row | null)?.phone);
  const dental = args.dental ? args.dental(session, mobile) : createDentalBooking(db, { accountId, sessionId: String(session.id), contactId: String(session.contact_id), mobile, env });
  const result = await appointmentExchange(exchange, dental, String(payload.flow_token));

  const screen = String(result.response.screen ?? '');
  if (result.submitted) {
    // Compare-and-set: a concurrent duplicate submit cannot record a second submission.
    await db.from('sdc_meta_flow_sessions').update({ status: 'submitted', screen: 'SUCCESS', seq: Number(session.seq) + 1, submitted_at: now.toISOString(), submission_ref: createHash('sha256').update(`sdcf-session:${session.id}`).digest('hex').slice(0, 32), updated_at: now.toISOString() })
      .eq('id', String(session.id)).in('status', LIVE);
  } else {
    await db.from('sdc_meta_flow_sessions').update({ status: 'active', screen: /^[A-Z][A-Z_]{0,39}$/.test(screen) ? screen : null, seq: Number(session.seq) + 1, updated_at: now.toISOString() })
      .eq('id', String(session.id)).in('status', LIVE);
  }
  await record(db, session, 'data_exchange', actionValue, typeof payload.screen === 'string' ? payload.screen : null, requestDigest, result.submitted ? 'submitted' : screen || 'answered', result.code ?? null);
  return reply(result.response);
}
