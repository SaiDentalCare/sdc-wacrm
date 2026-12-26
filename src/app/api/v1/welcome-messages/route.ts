// ============================================================
// POST /api/v1/welcome-messages — KareOps Connect (SDC Phase 6B.4).
//
// Sends ONE free welcome text to an existing contact's existing
// conversation, on the dental server's request, after KareOps itself has
// verified every welcome safeguard (src/lib/sdc/welcome.ts). Never creates
// a contact or a conversation.
//
// Auth: API key with the `messages:send` scope.
//
// Headers: `Idempotency-Key: sdcw:<clinic id>:<communication id>` (required;
// the `sdcw:` prefix marks the stored message as a welcome, which the
// staff-handling and cooldown checks rely on).
//
// Body:
//   {
//     "contact_id": "<uuid>",
//     "conversation_id": "<uuid>",
//     "trigger_message_id": "wamid…",     // the inbound message that triggered it
//     "text": "Hello …"                    // 1-1000 characters, final text
//   }
//
// Text: free text only; its only links may be one `<origin>/portal` and at
// most one `<origin>/portal/book`, origin listed in KAREOPS_WELCOME_LINK_ORIGINS.
//
// Hosted development (SDC 9C): only with SDC_WELCOME_AUTOMATION=enabled, on the acceptance sender and
// test recipients; controlled live reserves the `welcome` budget feature (service ceiling).
//
// Response (201): same shape as POST /api/v1/messages.
// Refusals: 403 with `welcome_*`, consent, testing or free-only codes.
// All refusals happen before Meta is contacted (nothing was sent). An
// ambiguous outcome is `outcome_unknown` (502) and is never retried.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { sendMessageToConversation, SendMessageError } from '@/lib/whatsapp/send-message';
import {
  beginSend,
  hashSendRequest,
  parseIdempotencyKey,
  runReservedSend,
  type SentResult,
} from '@/lib/sdc/idempotency';
import { parseContactIdField } from '@/lib/sdc/public-send-guards';
import { KareOpsPolicyError } from '@/lib/sdc/policy';
import { WELCOME_MESSAGES, WELCOME_REFERENCE, assertWelcomeAllowed, welcomeTextAllowed } from '@/lib/sdc/welcome';
import { isHostedDevelopment } from '@/lib/sdc/environment';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRIGGER_ID = /^[A-Za-z0-9._:=+/-]{1,200}$/;

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }
    const contactId = parseContactIdField(body.contact_id);
    const conversationId = typeof body.conversation_id === 'string' && UUID.test(body.conversation_id)
      ? body.conversation_id.toLowerCase()
      : null;
    const triggerMessageId = typeof body.trigger_message_id === 'string' && TRIGGER_ID.test(body.trigger_message_id)
      ? body.trigger_message_id
      : null;
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!contactId || !conversationId || !triggerMessageId) {
      return fail('bad_request', "'contact_id', 'conversation_id' and 'trigger_message_id' are required", 400);
    }
    if (!text || text.length > 1000) return fail('bad_request', "'text' must be 1-1000 characters", 400);
    // Not an open text sender: only the clinic's public portal/booking links
    // on an allowed origin, nothing else link-like. Refused before anything
    // is reserved, so the refusal is definite.
    if (!welcomeTextAllowed(text)) return fail('welcome_text_not_allowed', WELCOME_MESSAGES.welcome_text_not_allowed, 403);
    // Only text is accepted: no `type`, media, template or interactive fields.
    for (const field of ['type', 'template', 'media_url', 'interactive_payload', 'to']) {
      if (field in body) return fail('bad_request', `'${field}' is not accepted for a welcome message`, 400);
    }

    const idempotencyKey = parseIdempotencyKey(request.headers.get('idempotency-key'));
    if (!idempotencyKey || !WELCOME_REFERENCE.test(idempotencyKey)) {
      return fail('bad_request', 'A welcome needs an Idempotency-Key of the form sdcw:<id>:<id>', 400);
    }

    // A repeat of an earlier request returns the stored outcome, without
    // re-checking (the outcome of the first request stands).
    const begun = await beginSend(ctx.supabase, ctx.accountId, idempotencyKey, hashSendRequest({ ...body, kind: 'welcome' }));
    if (begun.kind === 'replay') return begun.response;

    return await runReservedSend(ctx.supabase, begun.reservation, async (track): Promise<SentResult> => {
      // Every welcome safeguard, checked under the reservation and
      // immediately before the send. A refusal is definite: the
      // reservation records it as failed and nothing is sent.
      try {
        await assertWelcomeAllowed(ctx.supabase, {
          accountId: ctx.accountId,
          contactId,
          conversationId,
          triggerMessageId,
          callerKey: idempotencyKey,
        });
      } catch (err) {
        if (err instanceof KareOpsPolicyError) throw new SendMessageError(err.code, err.message, err.status);
        throw err;
      }
      track({ conversationId, contactId, contactCreated: false });
      // Consent, testing allowlist and the 23-hour free window are applied
      // by the shared send core.
      const result = await sendMessageToConversation(ctx.supabase, ctx.accountId, {
        conversationId,
        messageType: 'text',
        contentText: text,
        clientReference: idempotencyKey,
        // SDC 9C: hosted development pins the acceptance sender; the `welcome` budget feature applies live.
        ...(isHostedDevelopment(process.env) ? { hostedSource: 'welcome' as const } : {}),
      });
      return {
        message_id: result.messageId,
        whatsapp_message_id: result.whatsappMessageId,
        conversation_id: conversationId,
        contact_id: contactId,
        contact_created: false,
      };
    });
  } catch (err) {
    if (err instanceof SendMessageError) return fail(err.code, err.message, err.status);
    return toApiErrorResponse(err);
  }
}

