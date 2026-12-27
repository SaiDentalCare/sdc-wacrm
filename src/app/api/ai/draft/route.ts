import { NextResponse, after } from 'next/server'
import { assertFeatureEnabled } from '@/lib/sdc/policy'
import { kareOpsDashboardResponse } from '@/lib/sdc/http'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { buildConversationContext } from '@/lib/ai/context'
import { retrieveKnowledge } from '@/lib/ai/knowledge'
import { generateReply } from '@/lib/ai/generate'
import { buildSystemPrompt } from '@/lib/ai/defaults'
import { latestUserMessage } from '@/lib/ai/query'
import { logAiUsage } from '@/lib/ai/usage'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { AiError } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'
import { acceptanceSimulationEnabled, assertTestRecipient } from '@/lib/sdc/testing-mode'
import { assertContactCanReceive } from '@/lib/sdc/consent'
import { unguardedAiBlocked } from '@/lib/sdc/ai-assist/config'
import { AiAssistError, generateGuardedDraft, parseAssistRequest } from '@/lib/sdc/ai-assist/assist'
import { redactText, TRANSLATE_LANGUAGES } from '@/lib/sdc/ai-assist/context'

const t = getT('Api')

/**
 * POST /api/ai/draft  (agent+)
 *
 * Body: { conversation_id }
 * Returns: { draft } — a suggested reply for the agent to edit + send.
 *
 * Uses the account's configured provider/key (BYO). Read-only: it never
 * sends or stores anything, just hands text back to the composer.
 *
 * KareOps Connect (SDC 9G): on SDC deployments the provider is reached only
 * through the guarded pipeline (src/lib/sdc/ai-assist): body
 * { conversation_id, mode?: reply_suggestion|rewrite|translate, text?, language?, tone? }
 * and an Idempotency-Key header; returns { draft, mode, execution, review_required }.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    // KareOps Connect (SDC W3): external AI follows clinic policy.
    const simulate = acceptanceSimulationEnabled(accountId, 'KAREOPS_SIMULATE_AI_DRAFTS')
    // SDC 9G: no unbudgeted provider call on an SDC deployment.
    const guarded = !simulate && unguardedAiBlocked()
    if (!simulate && !guarded) await assertFeatureEnabled(accountId, 'externalAiEnabled')

    const userLimit = checkRateLimit(`ai-draft:${userId}`, RATE_LIMITS.aiDraft)
    if (!userLimit.success) return rateLimitResponse(userLimit)
    // Also cap the whole team's draws on the shared BYO provider key.
    const accountLimit = checkRateLimit(
      `ai-draft-acct:${accountId}`,
      RATE_LIMITS.aiDraftAccount,
    )
    if (!accountLimit.success) return rateLimitResponse(accountLimit)

    const body = await request.json().catch(() => null)
    if (guarded) {
      const assist = parseAssistRequest(body, request.headers.get('idempotency-key'))
      const result = await generateGuardedDraft({ db: supabase, admin: supabaseAdmin() }, accountId, userId, assist)
      if (result.execution === 'external') {
        after(async () => {
          try {
            await logAiUsage(supabaseAdmin(), {
              accountId, conversationId: assist.conversationId, mode: 'draft',
              provider: result.provider, model: result.model, usage: result.usage,
            })
          } catch {
            console.error('[ai/draft] usage log skipped')
          }
        })
      }
      // Never sent here: staff review, edit and send it through the normal composer.
      return NextResponse.json({ draft: result.draft, mode: result.mode, execution: result.execution, review_required: true })
    }
    const conversationId =
      body && typeof body.conversation_id === 'string' ? body.conversation_id : ''
    if (!conversationId) {
      return NextResponse.json(
        { error: t('ai.conversationIdRequired') },
        { status: 400 },
      )
    }

    // RLS scopes the SSR client to the caller's account, so a missing
    // row means "not yours / not found" either way.
    const { data: conversation, error: convErr } = await supabase
      .from('conversations')
      .select('id, contact:contacts(id,phone)')
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle()
    if (convErr) {
      console.error('[ai/draft] conversation lookup error:', convErr)
      return NextResponse.json({ error: t('common.failedToLoadConversation') }, { status: 500 })
    }
    if (!conversation) {
      return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
    }

    if (simulate) {
      const contact = Array.isArray(conversation.contact) ? conversation.contact[0] : conversation.contact
      if (!contact) return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
      assertTestRecipient(contact.phone ?? '')
      await assertContactCanReceive(accountId, contact.id, { requireOptIn: true })
      // SDC 9G: the rewrite and translate modes are simulated too (no provider, no budget).
      const mode = body?.mode === 'rewrite' || body?.mode === 'translate' ? body.mode : 'reply_suggestion'
      const staffText = typeof body?.text === 'string' ? redactText(body.text).slice(0, 2000) : ''
      if (mode !== 'reply_suggestion' && !staffText) {
        return NextResponse.json({ error: 'Type the message to rewrite or translate first.', code: 'ai_text_required' }, { status: 400 })
      }
      const language = typeof body?.language === 'string' && Object.hasOwn(TRANSLATE_LANGUAGES, body.language)
        ? TRANSLATE_LANGUAGES[body.language as keyof typeof TRANSLATE_LANGUAGES]
        : 'English'
      return NextResponse.json({
        draft: mode === 'rewrite'
          ? `[Simulated rewrite] ${staffText}`
          : mode === 'translate'
            ? `[Simulated translation to ${language}] ${staffText}`
            : '[Simulated draft] Thank you for contacting the clinic. Please sign in to the patient portal for your appointment details.',
        simulated: true,
        mode,
        review_required: true,
      })
    }

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      // Decrypt failure — surface distinctly from "not configured".
      console.error('[ai/draft] loadAiConfig error:', err)
      throw new AiError(t('ai.storedKeyUndecryptable'), {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })
    if (!config) {
      return NextResponse.json(
        {
          error: t('ai.notConfigured'),
          code: 'ai_not_configured',
        },
        { status: 400 },
      )
    }

    const messages = await buildConversationContext(supabase, conversationId)
    // Nothing to draft from — a brand-new thread with no customer text
    // would otherwise produce a nonsensical reply-to-nothing.
    if (messages.length === 0) {
      return NextResponse.json(
        {
          error: t('ai.noMessages'),
          code: 'no_messages',
        },
        { status: 400 },
      )
    }

    // Ground the draft in the account's knowledge base (best-effort —
    // returns [] when there's no KB or retrieval fails).
    const knowledge = await retrieveKnowledge(
      supabase,
      accountId,
      config,
      latestUserMessage(messages),
    )

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'draft',
      knowledge,
    })

    const { text, usage } = await generateReply({ config, systemPrompt, messages })

    // Record spend on the account's BYO key. Best-effort + via the
    // service role (the log has no `authenticated` INSERT policy). This
    // must not fail or delay the draft the agent is waiting on, so:
    //  - the whole thing is wrapped (constructing the admin client throws
    //    if the service-role key is unset — that must not 500 the draft);
    after(async () => {
      try {
        await logAiUsage(supabaseAdmin(), {
          accountId,
          conversationId,
          mode: 'draft',
          provider: config.provider,
          model: config.model,
          usage,
        })
      } catch (logErr) {
        console.error('[ai/draft] usage log skipped:', logErr)
      }
    })

    return NextResponse.json({ draft: text })
  } catch (err) {
    const refused = kareOpsDashboardResponse(err)
    if (refused) return refused
    if (err instanceof AiAssistError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status })
    }
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      )
    }
    return toErrorResponse(err)
  }
}
