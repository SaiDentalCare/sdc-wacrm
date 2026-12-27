// ============================================================
// KareOps Connect (SDC Phase 9F) — sending a WhatsApp Flow message.
//
// One idempotent reservation per request key (the inbox's Idempotency-Key, or `sdca:<run>:<node>` from a
// workflow). The session row, and so its token, is created once per key; a retry after a crash rebuilds the
// same token. The message itself goes through the shared send core (consent with recorded opt-in, the test
// recipient allowlist, the 23-hour window, the pinned acceptance sender and the `meta_flow` budget feature on
// the live sender). Unknown outcomes are never resent.
// ============================================================

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { claimSend, executeReserved, hashMaterial } from '@/lib/sdc/idempotency';
import { hostedMetaFlows } from '@/lib/sdc/testing-mode';
import { sendMessageToConversation, SendMessageError } from '@/lib/whatsapp/send-message';
import { publishedDefinition, type FlowKind } from './definitions';
import { FLOW_TOKEN_TTL_MS, flowTokenHash, flowTokenSecret, issueFlowToken } from './tokens';

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

export type FlowSendResult =
  | { kind: 'sent'; replayed: boolean; sessionId: string | null; messageId: string | null }
  | { kind: 'failed'; code: string; message: string; status: number }
  | { kind: 'unknown' };

const failed = (code: string, message: string, status = 409): FlowSendResult => ({ kind: 'failed', code, message, status });

export async function sendFlowToConversation(db: SupabaseClient, args: {
  accountId: string; conversationId: string; flowKind: FlowKind; requestKey: string; senderId?: string | null; env?: Env; now?: Date;
}): Promise<FlowSendResult> {
  const env = args.env ?? process.env;
  const now = args.now ?? new Date();
  if (!hostedMetaFlows(env)) return failed('meta_flows_off', 'WhatsApp Flows are off on this deployment. Nothing was sent.', 403);
  const secret = flowTokenSecret(env);
  if (!secret) return failed('flow_token_unconfigured', 'Flow sessions are not configured (SDC_META_FLOW_TOKEN_SECRET). Nothing was sent.', 503);
  const definition = await publishedDefinition(db, args.accountId, args.flowKind);
  if (!definition) return failed('flow_not_published', 'No published appointment request Flow. Nothing was sent.');
  const { data: conversation } = await db.from('conversations').select('id, contact_id').eq('id', args.conversationId).eq('account_id', args.accountId).maybeSingle();
  if (!conversation) return failed('not_found', 'Conversation not found.', 404);
  const contactId = String((conversation as Row).contact_id);

  const claimed = await claimSend(db, args.accountId, args.requestKey, hashMaterial({ kind: 'meta_flow', conversation: args.conversationId, definition: definition.id }));
  if (claimed.kind === 'replay') {
    const replay = claimed.replay;
    if (replay.kind === 'sent') return { kind: 'sent', replayed: true, sessionId: null, messageId: replay.result.message_id };
    if (replay.code === 'idempotency_in_progress' || replay.code === 'outcome_unknown') return { kind: 'unknown' };
    return failed(replay.code, replay.message, replay.status);
  }

  // One session per request key: reused when this key is retried after a definite failure or a crash.
  const { data: existing } = await db.from('sdc_meta_flow_sessions').select('id, expires_at, contact_id').eq('account_id', args.accountId)
    .eq('request_key', args.requestKey).maybeSingle();
  let sessionId: string;
  let expiresAt: Date;
  if (existing && String((existing as Row).contact_id) === contactId) {
    sessionId = String((existing as Row).id);
    expiresAt = new Date(String((existing as Row).expires_at));
    await db.from('sdc_meta_flow_sessions').update({ status: 'issued', failure_code: null, updated_at: now.toISOString() }).eq('id', sessionId).eq('status', 'failed');
  } else {
    sessionId = randomUUID();
    expiresAt = new Date(now.getTime() + FLOW_TOKEN_TTL_MS);
    const token = issueFlowToken({ sessionId, accountId: args.accountId, contactId, expiresAt }, secret);
    const { error } = await db.from('sdc_meta_flow_sessions').insert({
      id: sessionId, account_id: args.accountId, definition_id: definition.id, contact_id: contactId, conversation_id: args.conversationId,
      token_hash: flowTokenHash(token), status: 'issued', expires_at: expiresAt.toISOString(), request_key: args.requestKey,
    });
    if (error) {
      // Definitely not sent: the reservation records a failure, so the same key may be retried.
      await executeReserved(db, claimed.reservation, async () => {
        throw new SendMessageError('flow_session_unavailable', 'The Flow session could not be stored. Nothing was sent.', 503);
      });
      return failed('flow_session_unavailable', 'The Flow session could not be stored. Nothing was sent.', 503);
    }
  }
  const flowToken = issueFlowToken({ sessionId, accountId: args.accountId, contactId, expiresAt }, secret);

  const outcome = await executeReserved(db, claimed.reservation, async (track) => {
    track({ conversationId: args.conversationId, contactId });
    const result = await sendMessageToConversation(db, args.accountId, {
      conversationId: args.conversationId, messageType: 'interactive', clientReference: args.requestKey, hostedSource: 'flow',
      senderId: args.senderId ?? null,
      flowMessage: { flowId: String(definition.meta_flow_id), flowToken, cta: String(definition.cta), bodyText: String(definition.body_text) },
    });
    return { message_id: result.messageId, whatsapp_message_id: result.whatsappMessageId, conversation_id: args.conversationId, contact_id: contactId, contact_created: false };
  });
  if (outcome.kind === 'sent' || outcome.kind === 'sent_unpersisted') {
    return { kind: 'sent', replayed: false, sessionId, messageId: outcome.kind === 'sent' ? outcome.result.message_id : null };
  }
  if (outcome.kind === 'failed') {
    await db.from('sdc_meta_flow_sessions').update({ status: 'failed', failure_code: outcome.code.slice(0, 60), updated_at: now.toISOString() }).eq('id', sessionId).eq('status', 'issued');
    return failed(outcome.code, outcome.message, outcome.status);
  }
  return { kind: 'unknown' };
}
