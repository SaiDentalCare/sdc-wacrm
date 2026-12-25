import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { sendReactionMessage } from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { assertContactCanReceive } from '@/lib/sdc/consent';
import { KareOpsPolicyError } from '@/lib/sdc/policy';
import { assertHostedRequestMode, assertTestRecipient, hostedSendContext } from '@/lib/sdc/testing-mode';
import { assertFreeServiceWindow } from '@/lib/sdc/free-only';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';
import {
  removeBusinessReaction,
  setBusinessReaction,
} from '@/lib/inbox/business-reaction';

const t = getT('Api');

/**
 * POST /api/whatsapp/react
 *
 * Body: { message_id: <internal UUID>, emoji: <single emoji or "" to remove> }
 *
 * Sends the reaction to Meta and mirrors it into `message_reactions`
 * (delete on empty emoji). Customer-side reactions are handled by the
 * webhook — this route only writes `actor_type = 'agent'` rows.
 */
export async function POST(request: Request) {
  try {
    // Reacting is a write operation (`canSendMessages`), and it pushes the
    // reaction to Meta before mirroring it locally — so, as on /send, a
    // missing role check let a read-only viewer put a visible reaction on
    // the customer's message even though RLS blocked the local mirror.
    const { supabase, accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(`react:${userId}`, RATE_LIMITS.react);
    if (!limit.success) {
      return rateLimitResponse(limit);
    }

    const body = await request.json();
    const { message_id, emoji } = body as {
      message_id?: string;
      emoji?: string;
    };

    if (!message_id || typeof emoji !== 'string') {
      return NextResponse.json(
        { error: t('react.idEmojiRequired') },
        { status: 400 },
      );
    }
    const hostedSender = hostedSendContext(accountId, 'reaction', 'inbox');
    assertHostedRequestMode(hostedSender, body.acceptance_mode);

    // Resolve target message + its conversation; verify ownership.
    const { data: targetMessage, error: msgError } = await supabase
      .from('messages')
      .select('id, message_id, conversation_id')
      .eq('id', message_id)
      .maybeSingle();

    if (msgError || !targetMessage) {
      return NextResponse.json({ error: t('react.messageNotFound') }, { status: 404 });
    }

    if (!targetMessage.message_id) {
      // No Meta ID yet — usually a sending/failed agent message. We can't
      // tell Meta to react to a message it never received.
      return NextResponse.json(
        { error: t('react.notSent') },
        { status: 400 },
      );
    }

    const { data: conversation, error: convError } = await supabase
      .from('conversations')
      .select('id, account_id, contact:contacts(id, phone, wa_user_id)')
      .eq('id', targetMessage.conversation_id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (convError || !conversation) {
      return NextResponse.json(
        { error: t('common.conversationNotFound') },
        { status: 404 },
      );
    }

    const contact = Array.isArray(conversation.contact)
      ? conversation.contact[0]
      : conversation.contact;
    if (hostedSender) {
      if (!targetMessage.message_id.startsWith('simulated:') || !contact?.id) {
        throw new KareOpsPolicyError('testing_message_not_allowed', 'Reactions are available only on simulated messages.');
      }
      assertTestRecipient(contact.phone ?? '');
      await assertContactCanReceive(accountId, contact.id, { requireOptIn: true });
      await assertFreeServiceWindow(supabase, conversation.id, { simulate: true });
    } else {
      const failure = await sendProviderReaction(supabase, accountId, contact, targetMessage.message_id, emoji);
      if (failure) return failure;
    }

    const mirrorError = emoji === ''
      ? await removeBusinessReaction(supabase, targetMessage.id)
      : await setBusinessReaction(supabase, {
        messageId: targetMessage.id,
        conversationId: targetMessage.conversation_id,
      }, userId, emoji);
    if (mirrorError) {
      console.error('[whatsapp/react] Reaction mirror failed:', mirrorError.message);
      return NextResponse.json({ error: t(emoji === '' ? 'react.dbDeleteFailed' : 'react.dbUpsertFailed') }, { status: 500 });
    }
    return NextResponse.json({ success: true, ...(hostedSender ? { simulated: true } : {}) });
  } catch (error) {
    if (error instanceof KareOpsPolicyError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    console.error('Error in WhatsApp react POST:', error);
    return toErrorResponse(error);
  }
}

async function sendProviderReaction(
  supabase: Awaited<ReturnType<typeof requireRole>>['supabase'],
  accountId: string,
  contact: Parameters<typeof resolveContactSendTarget>[0],
  messageId: string,
  emoji: string,
) {
    // Phone number, or the business-scoped user ID for a contact Meta
    // never gave us a number for (issue #519).
    const sendTarget = resolveContactSendTarget(contact);
    if (!sendTarget) {
      return NextResponse.json(
        { error: t('react.contactNoPhone') },
        { status: 400 },
      );
    }

    // WhatsApp config + access token. Account-scoped post-multi-user.
    const { data: config, error: configError } = await supabase
      .from('whatsapp_config')
      .select('phone_number_id, access_token')
      .eq('account_id', accountId)
      .single();

    if (configError || !config) {
      return NextResponse.json(
        { error: t('common.whatsappNotConfiguredDot') },
        { status: 400 },
      );
    }

    const accessToken = decrypt(config.access_token);

    try {
      await sendReactionMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: sendTarget.target,
        targetMessageId: messageId,
        emoji,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : t('react.unknownMetaError');
      console.error('[whatsapp/react] Meta send failed:', message);
      return NextResponse.json(
        { error: t('react.metaError', { message }) },
        { status: 502 },
      );
    }

    return null;
}
