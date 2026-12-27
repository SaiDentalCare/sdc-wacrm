// ============================================================
// Outbound message send — the core that both the dashboard's
// `/api/whatsapp/send` route and the public `/api/v1/messages`
// endpoint call.
//
// Given a conversation and message params, this:
//   1. validates the params for the message type,
//   2. loads the conversation + contact + WhatsApp config,
//   3. sends to Meta (with phone-variant retry + contact auto-fix),
//   4. persists the message + updates the conversation,
//   5. pauses any active Flow run for the contact (agent stepped in).
//
// It is transport-agnostic: it takes a `SupabaseClient` and an
// `accountId` and throws `SendMessageError` on failure. The callers
// own auth, rate-limiting, body parsing, and mapping the error to
// their respective response shapes (internal `{ error }` vs the v1
// envelope). Behaviour is identical to the original inline route —
// this is a straight extraction so the public endpoint can reuse it
// without duplicating ~250 lines of Meta plumbing.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  sendTextMessage,
  sendTemplateMessage,
  sendMediaMessage,
  sendInteractiveButtons,
  sendInteractiveList,
  sendFlowMessage,
  type MediaKind,
} from '@/lib/whatsapp/meta-api';
import {
  validateInteractivePayload,
  interactivePayloadPreviewText,
  type InteractiveMessagePayload,
} from '@/lib/whatsapp/interactive';
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { applyPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync';
import type { MessageTemplate } from '@/types';
import {
  resolveTemplateRow,
  templateBodyParams,
  templateContentText,
  templateHeaderMediaUrl,
} from '@/lib/whatsapp/template-body';
// KareOps Connect (SDC W3/W5/W7): clinic policy, consent and log redaction.
import { assertMessageAllowed, KareOpsPolicyError } from '@/lib/sdc/policy';
import { assertSimulatedTemplate, assertTestRecipient, hostedSendContext, type HostedSendSource, type HostedManualSender } from '@/lib/sdc/testing-mode';
import { assertContactCanReceive } from '@/lib/sdc/consent';
import { assertFreeServiceWindow } from '@/lib/sdc/free-only';
import { assertAllowlistedUtilityTemplate, assertTemplateContentHash, assertUtilityTemplateParams, revalidateUtilityTemplate } from '@/lib/sdc/utility-templates';
import { assertAllowlistedMarketingTemplate, revalidateMarketingTemplate } from '@/lib/sdc/marketing-templates';
import { assertMarketingConsent } from '@/lib/sdc/marketing-consent';
import { redactPhone, redactPortalTokens } from '@/lib/sdc/redact';

export const MEDIA_KINDS = ['image', 'video', 'document', 'audio'] as const;
export const VALID_MESSAGE_TYPES = [
  'text',
  'template',
  'interactive',
  ...MEDIA_KINDS,
] as const;

/**
 * Typed failure with a machine `code` and a suggested HTTP `status`.
 * Callers map it to their own response shape (`toErrorResponse` for
 * the dashboard route, the v1 envelope for the public endpoint).
 */
export class SendMessageError extends Error {
  readonly code: string;
  readonly status: number;
  /** KareOps Connect (SDC W1): set on `db_error` — Meta accepted this wamid. */
  readonly whatsappMessageId?: string;
  constructor(
    code: string,
    message: string,
    status: number,
    extra?: { cause?: unknown; whatsappMessageId?: string }
  ) {
    super(message, extra?.cause !== undefined ? { cause: extra.cause } : undefined);
    this.name = 'SendMessageError';
    this.code = code;
    this.status = status;
    this.whatsappMessageId = extra?.whatsappMessageId;
  }
}

export interface SendMessageParams {
  conversationId: string;
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  filename?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
  /** Legacy positional body params (only used if messageParams.body unset). */
  templateParams?: string[];
  /** Structured template params (header/body/buttons). */
  templateMessageParams?: unknown;
  /** SDC 9B.1: the synced content hash the caller confirmed (required from Dental, including reminders). */
  templateContentHash?: string | null;
  /** Structured payload for `messageType === 'interactive'`. */
  interactivePayload?: InteractiveMessagePayload | null;
  replyToMessageId?: string | null;
  senderId?: string | null;
  /** KareOps Connect (SDC W1): the API Idempotency-Key, stored on the message for reconciliation. */
  clientReference?: string | null;
  hostedSource?: HostedSendSource;
  /** SDC 9F: an in-window WhatsApp Flow message; only with `messageType: 'interactive'` and `hostedSource: 'flow'`. */
  flowMessage?: { flowId: string; flowToken: string; cta: string; bodyText: string } | null;
  /** SDC 9H: the running campaign of a `hostedSource: 'campaign'` recipient (set only by the campaign runtime). */
  campaignId?: string | null;
}

export interface SendMessageResult {
  /** Our `messages.id` (the persisted row). */
  messageId: string;
  /** Meta's `wamid` for the delivered message. */
  whatsappMessageId: string;
}

/**
 * Send a message in an existing conversation and persist it.
 *
 * `db` may be an RLS-scoped user client (dashboard) or the service-
 * role client (public API) — every query is filtered by `accountId`
 * either way, so tenancy holds regardless of which client is passed.
 */
/**
 * Validate the message-shape params (type, required content, caption
 * cap) independently of any DB state, throwing `SendMessageError` on a
 * bad payload. Exported so a caller can reject a malformed request
 * *before* it finds-or-creates a contact/conversation — otherwise an
 * invalid payload leaves an orphan empty conversation behind. The send
 * core calls this too, so validation can't be skipped.
 */
export function validateSendMessageParams(params: {
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  templateName?: string | null;
  interactivePayload?: InteractiveMessagePayload | null;
}): void {
  const { messageType, contentText, mediaUrl, templateName, interactivePayload } =
    params;

  if (!messageType) {
    throw new SendMessageError('bad_request', 'message_type is required', 400);
  }

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  if (!(VALID_MESSAGE_TYPES as readonly string[]).includes(messageType)) {
    throw new SendMessageError(
      'bad_request',
      `Unsupported message_type "${messageType}"`,
      400
    );
  }

  if (messageType === 'text' && !contentText) {
    throw new SendMessageError(
      'bad_request',
      'content_text is required for text messages',
      400
    );
  }

  if (messageType === 'template' && !templateName) {
    throw new SendMessageError(
      'bad_request',
      'template_name is required for template messages',
      400
    );
  }

  // Interactive: validate the full structured payload against Meta's
  // limits up front so a bad payload 400s before we touch Meta.
  if (messageType === 'interactive') {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      throw new SendMessageError('bad_request', result.error, 400);
    }
  }

  if (isMediaKind && !mediaUrl) {
    throw new SendMessageError(
      'bad_request',
      `media_url is required for ${messageType} messages`,
      400
    );
  }

  // Meta caps media captions at 1024 chars (audio carries none).
  if (
    isMediaKind &&
    messageType !== 'audio' &&
    typeof contentText === 'string' &&
    contentText.length > 1024
  ) {
    throw new SendMessageError(
      'bad_request',
      'Caption exceeds the 1024-character limit',
      400
    );
  }
}

export async function sendMessageToConversation(
  db: SupabaseClient,
  accountId: string,
  params: SendMessageParams
): Promise<SendMessageResult> {
  const {
    conversationId,
    messageType,
    contentText,
    mediaUrl,
    filename,
    templateName,
    templateLanguage,
    senderId,
    templateParams,
    templateMessageParams,
    interactivePayload,
    replyToMessageId,
    clientReference,
  } = params;

  if (!conversationId) {
    throw new SendMessageError(
      'bad_request',
      'conversation_id is required',
      400
    );
  }

  const flowMessage = params.flowMessage ?? null;
  if (flowMessage || params.hostedSource === 'flow') {
    if (!flowMessage || messageType !== 'interactive' || params.hostedSource !== 'flow' || interactivePayload) {
      throw new SendMessageError('bad_request', 'A WhatsApp Flow message needs the guarded Flow sender.', 400);
    }
  } else {
    validateSendMessageParams({
      messageType,
      contentText,
      mediaUrl,
      templateName,
      interactivePayload,
    });
  }

  let hostedSender: HostedManualSender | null;
  try {
    hostedSender = hostedSendContext(accountId, messageType, params.hostedSource);
    if (hostedSender && !clientReference) {
      throw new SendMessageError('bad_request', 'An Idempotency-Key is required for hosted WhatsApp acceptance.', 400);
    }
    if (hostedSender && clientReference) hostedSender = { ...hostedSender, requestKey: clientReference };
    // SDC 9H: a campaign recipient is a marketing template on the hosted sender, bound to its campaign.
    if (params.hostedSource === 'campaign' || params.campaignId) {
      if (!hostedSender || params.hostedSource !== 'campaign' || messageType !== 'template' || !params.campaignId ||
          !clientReference?.startsWith(`sdcm:${params.campaignId}:`)) {
        throw new SendMessageError('testing_message_not_allowed', 'Campaign messages are sent only by the guarded campaign runtime.', 403);
      }
      hostedSender = { ...hostedSender, campaignId: params.campaignId };
    }
    // SDC 9F: Flow messages exist only on the hosted acceptance sender.
    if (flowMessage && !hostedSender) {
      throw new SendMessageError('testing_message_not_allowed', 'WhatsApp Flow messages are available only on the hosted acceptance sender.', 403);
    }
  } catch (err) {
    if (err instanceof KareOpsPolicyError) throw new SendMessageError(err.code, err.message, err.status);
    throw err;
  }

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  // Conversation + contact, account-scoped.
  const { data: conversation, error: convError } = await db
    .from('conversations')
    .select('*, contact:contacts(*)')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .single();

  if (convError || !conversation) {
    throw new SendMessageError('not_found', 'Conversation not found', 404);
  }

  const contact = conversation.contact;

  // A contact is addressable by phone number OR by business-scoped user
  // ID. Meta withholds the phone number for a customer who has adopted
  // a WhatsApp username, so those contacts carry only a BSUID and are
  // reached through Meta's `recipient` field instead of `to` (issue
  // #519). Phone stays preferred when we have one: only it supports the
  // trunk-prefix variant retry below.
  const resolvedTarget = resolveContactSendTarget(contact);
  if (!resolvedTarget) {
    throw new SendMessageError(
      'bad_request',
      contact?.phone
        ? 'Invalid phone number format'
        : 'Contact has no phone number or WhatsApp user ID',
      400
    );
  }
  const sendTarget = resolvedTarget.target;
  const hasValidPhone = resolvedTarget.isPhone;
  const sanitizedPhone = hasValidPhone ? sendTarget : '';

  // WhatsApp config, account-scoped.
  const simulated = hostedSender?.mode === 'simulation';
  const { data: config, error: configError } = hostedSender?.mode === 'simulation'
    ? { data: { waba_id: hostedSender.wabaId, phone_number_id: hostedSender.phoneNumberId, access_token: '' }, error: null }
    : await db.from('whatsapp_config').select('*').eq('account_id', accountId).single();

  if (configError || !config) {
    throw new SendMessageError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }
  if (hostedSender && (config.waba_id !== hostedSender.wabaId || config.phone_number_id !== hostedSender.phoneNumberId)) {
    throw new SendMessageError('testing_message_not_allowed', 'The connected sender does not match the approved Meta test sender.', 403);
  }

  const accessToken = simulated ? '' : decrypt(config.access_token);

  // Self-heal legacy CBC ciphertexts. Fire-and-forget; idempotent.
  if (!simulated && isLegacyFormat(config.access_token)) {
    void supabaseAdmin()
      .from('whatsapp_config')
      .update({ access_token: encrypt(accessToken) })
      .eq('id', config.id)
      .then(({ error }: { error: { message: string } | null }) => {
        if (error) {
          console.warn(
            '[send-message] access_token GCM upgrade failed:',
            error.message
          );
        }
      });
  }

  // Resolve the reply target to its Meta message_id. The parent must
  // belong to this same conversation — otherwise a caller could quote
  // messages they can't see by guessing UUIDs.
  let contextMessageId: string | undefined;
  if (replyToMessageId) {
    const { data: parent, error: parentError } = await db
      .from('messages')
      .select('message_id, conversation_id')
      .eq('id', replyToMessageId)
      .eq('conversation_id', conversationId)
      .maybeSingle();

    if (parentError || !parent) {
      throw new SendMessageError(
        'bad_request',
        'reply_to_message_id not found in this conversation',
        400
      );
    }
    if (!parent.message_id) {
      console.warn(
        '[send-message] reply target has no Meta message_id; sending without context'
      );
    } else if (!simulated && parent.message_id.startsWith('simulated:')) {
      throw new SendMessageError('bad_request', 'A live message cannot reply to a simulated message.', 400);
    } else {
      contextMessageId = parent.message_id;
    }
  }

  // Template row — needed for the send-builder's header + button
  // components AND for the body we persist. The lookup tolerates the
  // en / en_US split so a caller that omits the language still resolves
  // a row (see resolveTemplateRow).
  let templateRow: MessageTemplate | null = null;
  let sendLanguage = templateLanguage || 'en_US';
  if (messageType === 'template' && templateName) {
    const resolved = await resolveTemplateRow(
      db,
      accountId,
      templateName,
      templateLanguage
    );
    if (resolved.malformed) {
      throw new SendMessageError(
        'template_malformed',
        'Template row is malformed locally — run "Sync from Meta" in Settings to repair it.',
        500
      );
    }
    templateRow = resolved.row;
    sendLanguage = resolved.language;
  }

  // KareOps Connect (SDC W3/W7): refuse before Meta is contacted when the
  // contact opted out (STOP) or the clinic policy forbids this message
  // kind (media, media-header or marketing templates).
  try {
    const campaign = hostedSender?.source === 'campaign';
    if (hostedSender) await assertContactCanReceive(accountId, contact.id, { requireOptIn: true });
    else await assertContactCanReceive(accountId, contact.id);
    // SDC 9H: explicit marketing consent, read again for this submission (a STOP after scheduling refuses here).
    if (campaign) await assertMarketingConsent(supabaseAdmin(), accountId, contact.id);
    if (simulated && messageType === 'template' && !campaign) {
      assertSimulatedTemplate(templateRow);
      if (templateLanguage !== templateRow?.language) {
        throw new KareOpsPolicyError('testing_template_not_allowed', 'Select the exact approved template language for simulation.');
      }
    }
    // SDC 9B.1/9B.2: the unfunded test sender and the controlled live sender send only allowlisted utility
    // templates with valid values (the live sender also reserves its template budget at the chokepoint).
    let utilityVariables = -1;
    let marketingVariables = -1;
    const structuredParams = templateMessageParams && typeof templateMessageParams === 'object'
      ? templateMessageParams as { headerText?: unknown; buttonParams?: unknown } : {};
    if (campaign) {
      // SDC 9H: an allowlisted MARKETING template in every stage (simulation included), the content bound at
      // approval and short static values; never the utility allowlist.
      marketingVariables = assertAllowlistedMarketingTemplate(templateRow, templateLanguage);
      if (templateRow) assertTemplateContentHash(templateRow, params.templateContentHash, true);
      assertUtilityTemplateParams(marketingVariables, templateBodyParams(templateParams, templateMessageParams), structuredParams);
    } else if ((hostedSender?.mode === 'meta_test_text' || hostedSender?.mode === 'live_business') && messageType === 'template') {
      utilityVariables = assertAllowlistedUtilityTemplate(templateRow, templateLanguage);
      // Dental binds the synced content at confirmation; a later sync that changed it is refused.
      if (templateRow) assertTemplateContentHash(templateRow, params.templateContentHash, params.hostedSource !== 'inbox');
      assertUtilityTemplateParams(utilityVariables, templateBodyParams(templateParams, templateMessageParams), structuredParams);
    }
    if (!hostedSender) await assertMessageAllowed(accountId, { messageType, template: templateRow });
    // Manual testing mode: only allowlisted numbers (a BSUID never matches).
    assertTestRecipient(hasValidPhone ? sanitizedPhone : '');
    // SDC Phase 6A free-only: text only inside the verified 23-hour window.
    if (messageType === 'text' || (hostedSender && messageType !== 'template')) {
      await assertFreeServiceWindow(db, conversationId, { simulate: simulated });
    }
    // Last check before submission: Meta's current definition, read again for every send.
    if (hostedSender && utilityVariables >= 0 && templateRow) {
      hostedSender = { ...hostedSender, verifiedTemplate: await revalidateUtilityTemplate({
        wabaId: hostedSender.wabaId, accessToken, row: templateRow, language: sendLanguage, bodyParams: utilityVariables,
      }) };
    }
    if (hostedSender && campaign && !simulated && marketingVariables >= 0 && templateRow) {
      hostedSender = { ...hostedSender, verifiedTemplate: await revalidateMarketingTemplate({
        wabaId: hostedSender.wabaId, accessToken, row: templateRow, language: sendLanguage, bodyParams: marketingVariables,
      }) };
    }
  } catch (err) {
    if (err instanceof KareOpsPolicyError) {
      throw new SendMessageError(err.code, err.message, err.status);
    }
    throw err;
  }

  const attempt = async (phone: string): Promise<string> => {
    if (messageType === 'template') {
      const result = await sendTemplateMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        accountId,
        templateName: templateName!,
        language: sendLanguage,
        template: templateRow ?? undefined,
        messageParams: templateMessageParams ?? undefined,
        params: templateParams || [],
        contextMessageId,
        ...(hostedSender ? { hostedSender } : {}),
      });
      return result.messageId;
    }
    if (isMediaKind) {
      const result = await sendMediaMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        accountId,
        kind: messageType as MediaKind,
        link: mediaUrl!,
        caption: contentText || undefined,
        filename: filename || undefined,
        contextMessageId,
        ...(hostedSender ? { hostedSender } : {}),
      });
      return result.messageId;
    }
    if (flowMessage && hostedSender) {
      const result = await sendFlowMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        ...flowMessage,
        hostedSender,
      });
      return result.messageId;
    }
    if (messageType === 'interactive') {
      const p = interactivePayload!;
      if (p.kind === 'buttons') {
        const result = await sendInteractiveButtons({
          phoneNumberId: config.phone_number_id,
          accessToken,
          to: phone,
          bodyText: p.body,
          headerText: p.header || undefined,
          footerText: p.footer || undefined,
          buttons: p.buttons,
          contextMessageId,
        });
        return result.messageId;
      }
      const result = await sendInteractiveList({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        bodyText: p.body,
        buttonLabel: p.button_label,
        headerText: p.header || undefined,
        footerText: p.footer || undefined,
        sections: p.sections,
        contextMessageId,
      });
      return result.messageId;
    }
    const result = await sendTextMessage({
      phoneNumberId: config.phone_number_id,
      accessToken,
      to: phone,
      text: contentText!,
      contextMessageId,
      ...(hostedSender ? { hostedSender } : {}),
    });
    return result.messageId;
  };

  // Send via Meta — retry across phone-number variants if Meta rejects
  // with "recipient not in allowed list"; persist a working variant
  // back to the contact so the next send goes straight through.
  let waMessageId = '';
  let workingPhone = sendTarget;
  try {
    // Variants only make sense for a phone number — a BSUID is opaque
    // and has exactly one correct form, so it gets a single attempt.
    const variants = hasValidPhone && !hostedSender ? phoneVariants(sanitizedPhone) : [sendTarget];
    let lastError: unknown = null;

    for (const variant of variants) {
      try {
        waMessageId = await attempt(variant);
        workingPhone = variant;
        lastError = null;
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!isRecipientNotAllowedError(message)) {
          throw err;
        }
        lastError = err;
        console.warn(
          `[send-message] variant "${redactPhone(variant)}" rejected by Meta, trying next…`
        );
      }
    }

    if (lastError) throw lastError;
  } catch (err) {
    // Refused before fetch (manual testing mode): definitely not sent.
    if (err instanceof KareOpsPolicyError) {
      throw new SendMessageError(err.code, err.message, err.status);
    }
    const message =
      err instanceof Error ? err.message : 'Unknown Meta API error';
    console.error('[send-message] Meta send failed for all variants:', message);
    // The cause lets the idempotent API path tell a Meta 4xx rejection
    // from an ambiguous timeout or 5xx (SDC W1).
    throw new SendMessageError('meta_error', `Meta API error: ${message}`, 502, { cause: err });
  }

  if (hasValidPhone && workingPhone !== sanitizedPhone) {
    console.log(
      `[send-message] Auto-corrected contact phone: ${redactPhone(sanitizedPhone)} → ${redactPhone(workingPhone)}`
    );
    await db
      .from('contacts')
      .update({ phone: workingPhone })
      .eq('id', contact.id)
      .eq('account_id', accountId);
  }

  // Persist the sent message. Field names MUST match the messages
  // schema (see 001_initial_schema.sql).
  // Interactive messages persist the body as content_text (so the
  // conversation-list preview reads sensibly) plus the full structured
  // payload so the thread can re-render the buttons / rows.
  //
  // Templates persist the *substituted* body. The composer pre-renders
  // and posts it as contentText; every other caller (the public API,
  // most importantly) sends none, and storing null there left the
  // Inbox rendering an empty bubble — issue #483.
  const persistedText =
    flowMessage
      ? flowMessage.bodyText
      : messageType === 'interactive'
      ? interactivePayload!.body
      : messageType === 'template'
        ? templateContentText(
            templateRow,
            templateBodyParams(templateParams, templateMessageParams),
            contentText
          )
        : redactPortalTokens(contentText ?? null);

  const { data: messageRecord, error: msgError } = await db
    .from('messages')
    .insert({
      conversation_id: conversationId,
      sender_type: 'agent',
      sender_id: senderId ?? null,
      content_type: messageType,
      content_text: persistedText,
      media_url:
        messageType === 'template'
          ? templateHeaderMediaUrl(templateRow, templateMessageParams)
          : mediaUrl || null,
      template_name: templateName || null,
      interactive_payload:
        messageType === 'interactive' && !flowMessage ? interactivePayload : null,
      message_id: waMessageId,
      status: 'sent',
      reply_to_message_id: replyToMessageId || null,
      ...(clientReference ? { sdc_client_reference: clientReference } : {}),
    })
    .select()
    .single();

  if (msgError) {
    console.error('[send-message] error inserting sent message:', msgError.code ?? msgError.message);
    throw new SendMessageError(
      'db_error',
      simulated ? 'Could not save the simulated message.' : `Message sent to Meta but failed to save to DB: ${msgError.message}`,
      500,
      { whatsappMessageId: waMessageId }
    );
  }

  if (simulated) return { messageId: messageRecord.id, whatsappMessageId: waMessageId };
  await applyPendingMessageStatuses(supabaseAdmin(), accountId, waMessageId);

  const lastMessageText =
    flowMessage
      ? flowMessage.bodyText
      : messageType === 'interactive'
      ? interactivePayloadPreviewText(interactivePayload!)
      : persistedText || `[${messageType}]`;

  await db
    .from('conversations')
    .update({
      last_message_text: lastMessageText,
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversationId)
    .eq('account_id', accountId);

  // Pause any active Flow run for this contact — the agent stepping in
  // is the strongest "yield, human is here" signal. Best-effort.
  try {
    const { error: pauseErr } = await supabaseAdmin()
      .from('flow_runs')
      .update({
        status: 'paused_by_agent',
        ended_at: new Date().toISOString(),
        end_reason: 'agent_replied',
      })
      .eq('account_id', accountId)
      .eq('contact_id', contact.id)
      .eq('status', 'active');
    if (pauseErr) {
      console.error('[flows] pause-on-agent-send failed:', pauseErr.message);
    }
  } catch (err) {
    console.error(
      '[flows] pause-on-agent-send threw:',
      err instanceof Error ? err.message : err
    );
  }

  return { messageId: messageRecord.id, whatsappMessageId: waMessageId };
}
