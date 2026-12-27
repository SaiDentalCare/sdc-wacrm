// ============================================================
// KareOps Connect (SDC Phase 9F) — completed Flow responses (`interactive.nfm_reply` webhook messages).
//
// Called by the WhatsApp webhook after its signature check and only for a first (non-replayed) inbound
// message. The message itself is stored with fixed text: `response_json` is never stored or forwarded. The
// token must belong to a session of THIS account and THIS contact (a token presented by another contact or on
// another account's number is refused), and a session completes once.
// ============================================================

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { hostedMetaFlows } from '@/lib/sdc/testing-mode';
import { loadLiveSession } from './endpoint';

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

export const FLOW_REPLY_TEXT = '[WhatsApp form submitted]';

export type FlowReplyOutcome = 'flows_off' | 'invalid' | 'refused' | 'completed' | 'duplicate' | 'not_submitted';

export async function handleFlowReply(db: SupabaseClient, args: {
  accountId: string; contactId: string; whatsappMessageId: string; responseJson: unknown; env?: Env; now?: Date;
}): Promise<FlowReplyOutcome> {
  const env = args.env ?? process.env;
  const now = args.now ?? new Date();
  if (!hostedMetaFlows(env)) return 'flows_off';
  if (typeof args.responseJson !== 'string' || args.responseJson.length > 4096) return 'invalid';
  let token: unknown;
  try { token = (JSON.parse(args.responseJson) as Row)?.flow_token; } catch { return 'invalid'; }
  // A completion may arrive after expiry of the interaction window only within the token's own lifetime.
  const session = await loadLiveSession(db, token, env, now) ?? null;
  if (!session || String(session.account_id) !== args.accountId || String(session.contact_id) !== args.contactId) return 'refused';
  const requestDigest = createHash('sha256').update(`nfm:${args.whatsappMessageId}`).digest('hex');
  const record = (outcome: string, code: string | null) => db.from('sdc_meta_flow_responses').upsert({
    account_id: args.accountId, session_id: session.id, kind: 'nfm_reply', action: 'complete', screen: null,
    request_digest: requestDigest, outcome, code,
  }, { onConflict: 'session_id,kind,request_digest', ignoreDuplicates: true });

  if (session.status === 'completed') { await record('duplicate', null); return 'duplicate'; }
  if (!['issued', 'active', 'submitted'].includes(String(session.status))) { await record('refused', String(session.status)); return 'refused'; }
  if (session.status !== 'submitted') {
    // The form closed without a request reaching the clinic: nothing to forward; the session ends.
    await db.from('sdc_meta_flow_sessions').update({ status: 'completed', failure_code: 'not_submitted', completed_at: now.toISOString(), updated_at: now.toISOString() })
      .eq('id', String(session.id)).in('status', ['issued', 'active']);
    await record('not_submitted', 'not_submitted');
    return 'not_submitted';
  }
  const { data } = await db.from('sdc_meta_flow_sessions').update({ status: 'completed', completed_at: now.toISOString(), updated_at: now.toISOString() })
    .eq('id', String(session.id)).eq('status', 'submitted').select('id').maybeSingle();
  await record(data ? 'completed' : 'duplicate', null);
  return data ? 'completed' : 'duplicate';
}
