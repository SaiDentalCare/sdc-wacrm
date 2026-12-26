// ============================================================
// POST /api/v1/messages — send a WhatsApp message via the public API.
//
// The headline public endpoint (issue #245). Unlike the dashboard's
// `/api/whatsapp/send` (which takes an internal `conversation_id`),
// this takes a phone number — what an external automation actually
// has — resolves-or-creates the contact + conversation, then runs the
// same shared send core.
//
// Auth: API key with the `messages:send` scope. Account context (and
// the service-role client) come from `requireApiKey`.
//
// Body:
//   {
//     "to": "+14155550123",                 // required, E.164
//     "type": "text",                        // text|template|image|video|document|audio (default: text)
//     "text": "Hello!",                      // text body, or media caption
//     "media_url": "https://…/file.pdf",     // required for image/video/document/audio
//     "filename": "invoice.pdf",             // optional, document filename
//     "template": {                          // required when type=template
//       "name": "order_update",
//       "language": "en_US",
//       "params": ["A123"] | { "body": [...] }   // array = positional body; object = structured
//     },
//     "reply_to_message_id": "<uuid>",       // optional, must be in the same conversation
//     "name": "Jane Doe",                    // optional, names a newly-created contact
//     "contact_id": "<uuid>",                // optional (SDC): send only to this EXISTING contact
//     "purpose": "reminder"                  // optional (SDC 9D): Dental appointment reminder, hosted only
//   }
//
// Response (201):
//   { "data": { "message_id", "whatsapp_message_id", "conversation_id",
//               "contact_id", "contact_created",
//               "sender_budget"? } }   // SDC 9B.2: controlled live sender only, see sender-budget.ts
//
// SDC 9D: `purpose: "reminder"` is a template-only automated reminder. Hosted development only, with
// SDC_REMINDER_AUTOMATION=enabled, an existing contact and an Idempotency-Key `sdcr:<clinic>:<id>`.
//
// KareOps Connect (SDC W1): an optional `Idempotency-Key` header reserves
// the key durably before Meta is contacted. A repeat never sends twice;
// see src/lib/sdc/idempotency.ts for the replay and `unknown` rules.
// ============================================================

import { after } from 'next/server';

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import {
  sendMessageToConversation,
  validateSendMessageParams,
  SendMessageError,
} from '@/lib/whatsapp/send-message';
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive';
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver';
import {
  beginSend,
  hashSendRequest,
  parseIdempotencyKey,
  runReservedSend,
  type SendReservation,
  type SendTracking,
  type SentResult,
} from '@/lib/sdc/idempotency';
import {
  assertExistingContactForSend,
  assertPublicTemplateAllowed,
  assertResolvedContact,
  parseContactIdField,
} from '@/lib/sdc/public-send-guards';
import { freeOnlyRefusal } from '@/lib/sdc/free-only';
import { assertHostedRequestMode, assertTestRecipient, hostedSendContext, outboundAvailability } from '@/lib/sdc/testing-mode';
import { KareOpsPolicyError } from '@/lib/sdc/policy';
import { isHostedDevelopment } from '@/lib/sdc/environment';
import { readSenderAttempt } from '@/lib/sdc/sender-budget';

const REMINDER_REFERENCE = /^sdcr:[a-f0-9]{24}:[a-f0-9]{24}$/;

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const to = typeof body.to === 'string' ? body.to.trim() : '';
    if (!to) {
      return fail('bad_request', "'to' is required", 400);
    }

    const type = typeof body.type === 'string' ? body.type : 'text';
    // SDC 9D: the only accepted purpose. A reminder is never a manual send and never leaves outside hosted acceptance.
    if (body.purpose !== undefined && body.purpose !== 'reminder') return fail('bad_request', "'purpose' must be 'reminder'", 400);
    const reminder = body.purpose === 'reminder';
    if (reminder && (type !== 'template' || !isHostedDevelopment(process.env))) {
      return fail('testing_message_not_allowed', 'Automated reminders are utility templates on hosted development acceptance only. Nothing was sent.', 403);
    }

    // Unpack the optional `template` object into the flat params the
    // send core expects. `params` as an array → legacy positional body
    // params; as an object → structured header/body/button params.
    const template =
      body.template && typeof body.template === 'object'
        ? (body.template as Record<string, unknown>)
        : null;
    const templateParams = Array.isArray(template?.params)
      ? (template.params as unknown[]).filter(
          (p): p is string => typeof p === 'string'
        )
      : undefined;
    const templateMessageParams =
      template?.params && !Array.isArray(template.params)
        ? template.params
        : undefined;

    // Validate the message shape BEFORE resolveConversationByPhone
    // finds-or-creates a contact + conversation, so a bad payload 400s
    // without leaving an orphan contact/conversation behind.
    // Validated by `validateSendMessageParams` below; the cast just bridges
    // the untyped JSON body to the send-core param type.
    const interactivePayload =
      body.interactive_payload && typeof body.interactive_payload === 'object'
        ? (body.interactive_payload as InteractiveMessagePayload)
        : null;

    validateSendMessageParams({
      messageType: type,
      contentText: typeof body.text === 'string' ? body.text : null,
      mediaUrl: typeof body.media_url === 'string' ? body.media_url : null,
      templateName: typeof template?.name === 'string' ? template.name : null,
      interactivePayload,
    });

    // KareOps Connect (SDC Phase 6A): free-only mode sends text only. Refused
    // before anything is reserved or created, so the refusal is definite.
    // (Text outside the 23-hour window is refused by the send core.)
    // SDC 9B.1: on the unfunded Meta test sender, allowlisted utility templates are the one exception;
    // the send core checks the template, its values and Meta's current definition before submission.
    // SDC 9B.2/9D: the same on the budgeted live sender, and for reminders behind their own switch.
    const availability = outboundAvailability(ctx.accountId);
    const testSenderTemplate = type === 'template' && (reminder ? availability.reminderTemplates : availability.utilityTemplates);
    const freeOnly = testSenderTemplate ? null : freeOnlyRefusal({ messageType: type });
    if (freeOnly) return fail(freeOnly.code, freeOnly.message, freeOnly.status);

    // KareOps Connect (SDC Phase 4): with `contact_id` the send goes only to
    // that existing contact. Checked before anything is reserved or created.
    const contactId = parseContactIdField(body.contact_id);
    const hosted = hostedSendContext(ctx.accountId, type, reminder ? 'reminder' : 'dental');
    assertHostedRequestMode(hosted, body.acceptance_mode);
    const idempotencyKey = parseIdempotencyKey(request.headers.get('idempotency-key'));
    if (reminder && (!idempotencyKey || !REMINDER_REFERENCE.test(idempotencyKey))) {
      return fail('bad_request', 'A reminder needs an Idempotency-Key of the form sdcr:<id>:<id>', 400);
    }
    let hostedConversationId: string | null = null;
    if (hosted) {
      if (!contactId || !idempotencyKey) return fail('bad_request', 'Hosted acceptance requires an existing contact and Idempotency-Key.', 400);
      assertTestRecipient(to);
    }
    if (contactId) await assertExistingContactForSend(ctx.supabase, ctx.accountId, contactId, to);
    if (hosted) {
      const { data, error } = await ctx.supabase.from('conversations').select('id')
        .eq('account_id', ctx.accountId).eq('contact_id', contactId).order('created_at', { ascending: true }).limit(1).maybeSingle();
      if (error || !data) return fail('testing_message_not_allowed', 'An existing test conversation with inbound WhatsApp activity is required.', 403);
      hostedConversationId = data.id;
    }

    // KareOps Connect (SDC Phase 4A): the public API sends only approved
    // utility templates without media headers, whatever the caller checked.
    // Refused before anything is reserved, so the refusal is definite.
    if (type === 'template') {
      await assertPublicTemplateAllowed(
        ctx.supabase,
        ctx.accountId,
        typeof template?.name === 'string' ? template.name : '',
        typeof template?.language === 'string' ? template.language : null,
      );
    }

    // KareOps Connect (SDC W1): reserve the Idempotency-Key, if any, before
    // a contact is created or anything is sent.
    let reservation: SendReservation | null = null;
    if (idempotencyKey) {
      const begun = await beginSend(ctx.supabase, ctx.accountId, idempotencyKey, hashSendRequest(body));
      if (begun.kind === 'replay') return begun.response;
      reservation = begun.reservation;
    }

    const perform = async (track: (t: SendTracking) => void): Promise<SentResult> => {
    // Find-or-create the conversation for this phone, then send. Both
    // steps share `SendMessageError`, so one catch maps the whole
    // pipeline to the envelope.
    const resolved = hostedConversationId && contactId
      ? { conversationId: hostedConversationId, contactId, contactCreated: false, conversationCreated: false }
      : await resolveConversationByPhone(
      ctx.supabase,
      ctx.accountId,
      to,
      typeof body.name === 'string' ? body.name : null
    );
    if (contactId) assertResolvedContact(contactId, resolved);
    track({
      conversationId: resolved.conversationId,
      contactId: resolved.contactId,
      contactCreated: resolved.contactCreated,
    });

    if (resolved.conversationCreated) {
      after(() =>
        dispatchWebhookEvent(ctx.supabase, ctx.accountId, 'conversation.created', {
          conversation_id: resolved.conversationId,
          contact_id: resolved.contactId,
        })
      );
    }

    const result = await sendMessageToConversation(
      ctx.supabase,
      ctx.accountId,
      {
        conversationId: resolved.conversationId,
        messageType: type,
        contentText: typeof body.text === 'string' ? body.text : null,
        mediaUrl: typeof body.media_url === 'string' ? body.media_url : null,
        filename: typeof body.filename === 'string' ? body.filename : null,
        templateName: typeof template?.name === 'string' ? template.name : null,
        templateLanguage:
          typeof template?.language === 'string' ? template.language : null,
        templateParams,
        templateMessageParams,
        templateContentHash: typeof template?.content_hash === 'string' ? template.content_hash : null,
        interactivePayload,
        replyToMessageId:
          typeof body.reply_to_message_id === 'string'
            ? body.reply_to_message_id
            : null,
        clientReference: idempotencyKey,
        ...(hosted ? { hostedSource: reminder ? 'reminder' as const : 'dental' as const } : {}),
      }
    );

    // SDC 9B.2: cost evidence for the controlled live sender (reserved ceiling, linked message).
    const senderBudget = hosted?.mode === 'live_business' && idempotencyKey
      ? await readSenderAttempt(hosted.phoneNumberId, ctx.accountId, idempotencyKey) : null;
    return {
      message_id: result.messageId,
      whatsapp_message_id: result.whatsappMessageId,
      conversation_id: resolved.conversationId,
      contact_id: resolved.contactId,
      contact_created: resolved.contactCreated,
      ...(senderBudget ? { sender_budget: senderBudget } : {}),
    };
    };

    if (reservation) return await runReservedSend(ctx.supabase, reservation, perform);
    return ok(await perform(() => undefined), 201);
  } catch (err) {
    if (err instanceof SendMessageError || err instanceof KareOpsPolicyError) {
      return fail(err.code, err.message, err.status);
    }
    return toApiErrorResponse(err);
  }
}
