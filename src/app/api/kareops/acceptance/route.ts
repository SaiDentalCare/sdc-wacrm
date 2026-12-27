import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { triggerMatches } from '@/lib/automations/engine'
import { matchesKeywordTrigger } from '@/lib/flows/engine'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import type { KeywordTriggerConfig } from '@/lib/flows/types'
import { assertContactCanReceive } from '@/lib/sdc/consent'
import { KareOpsPolicyError } from '@/lib/sdc/policy'
import { ACCEPTANCE_SCENARIOS, acceptanceSimulationEnabled, assertSimulatedTemplate, assertTestRecipient, testPhoneDigits } from '@/lib/sdc/testing-mode'
import { applyMessageStatus } from '@/lib/whatsapp/message-status-sync'
import { applyCampaignRecipientStatus } from '@/lib/sdc/campaigns/runtime'

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const STATUSES = ['delivered', 'read', 'failed']

function reply(data: object, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } })
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`acceptance:${userId}`, RATE_LIMITS.automationTrigger)
    if (!limit.success) return rateLimitResponse(limit)
    const body = await request.json().catch(() => null)
    const stage = body?.stage as keyof typeof ACCEPTANCE_SCENARIOS
    if (typeof stage !== 'string' || !Object.hasOwn(ACCEPTANCE_SCENARIOS, stage) || !acceptanceSimulationEnabled(accountId, ACCEPTANCE_SCENARIOS[stage])) {
      return reply({ error: 'This acceptance simulation is disabled for this account.' }, 403)
    }

    const id = body.id
    const text = body.text ?? ''
    if (typeof id !== 'string' || !UUID.test(id) || typeof text !== 'string' || text.length > 256) {
      return reply({ error: 'Use a valid record ID and at most 256 characters of synthetic input.' }, 400)
    }

    if (stage === 'automation') {
      const { data, error } = await supabase.from('automations').select('*').eq('account_id', accountId).eq('id', id).maybeSingle()
      if (error || !data) return reply({ error: 'Automation not available.' }, 404)
      const { data: steps, error: stepsError } = await supabase.from('automation_steps').select('step_type').eq('automation_id', id).order('position').limit(10)
      if (stepsError) return reply({ error: 'Automation steps unavailable.' }, 503)
      const matches = data.trigger_type === body.trigger && triggerMatches(data, {
        message_text: text,
        interactive_reply_id: text,
        tag_id: text,
      })
      return reply({ simulated: true, matches, active: data.is_active, configuredStepTypes: steps.map(step => step.step_type) })
    }

    if (stage === 'internal_flow') {
      const { data, error } = await supabase.from('flows').select('status,trigger_type,trigger_config,entry_node_id').eq('account_id', accountId).eq('id', id).maybeSingle()
      if (error || !data) return reply({ error: 'Internal flow not available.' }, 404)
      const matches = data.trigger_type === 'keyword'
        ? matchesKeywordTrigger(text, (data.trigger_config ?? {}) as KeywordTriggerConfig)
        : data.trigger_type === 'first_inbound_message' && body.trigger === 'first_inbound_message'
      return reply({ simulated: true, matches, active: data.status === 'active', hasEntryNode: Boolean(data.entry_node_id) })
    }

    if (stage === 'broadcast') {
      const ids = text.split(',').map(value => value.trim())
      if (ids.length > 5 || ids.some(value => !UUID.test(value))) return reply({ error: 'Use one to five synthetic contact IDs.' }, 400)
      const { data: template, error } = await supabase.from('message_templates')
        .select('name,language,category,status,header_type').eq('account_id', accountId).eq('id', id).maybeSingle()
      if (error || !template) return reply({ error: 'Template not available.' }, 404)
      assertSimulatedTemplate(template)
      const uniqueIds = [...new Set(ids)]
      const contacts = await supabase.from('contacts').select('id,phone').eq('account_id', accountId).in('id', uniqueIds)
      if (contacts.error || contacts.data.length !== uniqueIds.length) return reply({ error: 'Synthetic test audience not available.' }, 404)
      const distinctPhones = new Set<string>()
      for (const contact of contacts.data) {
        assertTestRecipient(contact.phone ?? '')
        await assertContactCanReceive(accountId, contact.id, { requireOptIn: true })
        distinctPhones.add(testPhoneDigits(contact.phone ?? '')!)
      }
      return reply({ simulated: true, approvedRecipients: distinctPhones.size, duplicateRecipients: ids.length - distinctPhones.size })
    }

    if (stage === 'scheduled') {
      // The existing queue is service-role only. Always scope by the authenticated account.
      const { data, error } = await supabaseAdmin().from('automation_pending_executions')
        .select('status,run_at,contact_id').eq('account_id', accountId).eq('id', id).maybeSingle()
      if (error || !data) return reply({ error: 'Scheduled execution not available.' }, 404)
      const contact = await supabase.from('contacts').select('id,phone').eq('account_id', accountId).eq('id', data.contact_id).maybeSingle()
      if (contact.error || !contact.data) return reply({ error: 'Synthetic test contact not available.' }, 404)
      assertTestRecipient(contact.data.phone ?? '')
      await assertContactCanReceive(accountId, contact.data.id, { requireOptIn: true })
      return reply({ simulated: true, status: data.status, due: data.status === 'pending' && Date.parse(data.run_at) <= Date.now() })
    }

    if (!STATUSES.includes(body.status)) return reply({ error: 'Select delivered, read or failed.' }, 400)
    const { data, error } = await supabase.from('messages')
      .select('message_id,conversation:conversations!inner(account_id,contact:contacts(id,phone))')
      .eq('id', id).eq('conversation.account_id', accountId).maybeSingle()
    if (error || !data?.message_id?.startsWith('simulated:')) return reply({ error: 'Simulated message not available.' }, 404)
    const conversation = Array.isArray(data.conversation) ? data.conversation[0] : data.conversation
    const contact = Array.isArray(conversation?.contact) ? conversation.contact[0] : conversation?.contact
    if (!contact) return reply({ error: 'Synthetic test contact not available.' }, 404)
    assertTestRecipient(contact.phone ?? '')
    await assertContactCanReceive(accountId, contact.id, { requireOptIn: true })
    // The status helper needs service-role update access, after the scoped simulated-message lookup.
    const changed = await applyMessageStatus(supabaseAdmin(), accountId, {
      wamid: data.message_id, status: body.status, statusAt: new Date().toISOString(),
      failure: body.status === 'failed' ? { code: 0, title: 'Simulated delivery failure', details: null } : null,
    })
    // SDC 9H: a simulated campaign message advances its recipient too (same monotonic rules as the webhook).
    if (changed.some((row) => row.sdc_client_reference?.startsWith('sdcm:'))) {
      await applyCampaignRecipientStatus(supabaseAdmin(), accountId, { wamid: data.message_id, status: body.status, at: new Date().toISOString() })
    }
    return reply({ simulated: true, advanced: changed.length })
  } catch (error) {
    if (error instanceof KareOpsPolicyError) return reply({ error: error.message, code: error.code }, error.status)
    return toErrorResponse(error)
  }
}
