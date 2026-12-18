// KareOps Connect (Phase 3B) — the webhook routes `smb_message_echoes` to the
// echo recorder only: signature first, and none of the customer-message
// pipeline (consent keywords, flows, automations, AI, unread) runs for it.
import crypto from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ afterCallbacks: [] as (() => Promise<void> | void)[], fromCalls: [] as string[] }))

vi.mock('next/server', () => ({
  after: (cb: () => Promise<void> | void) => {
    h.afterCallbacks.push(cb)
  },
  NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, ...init }) },
}))
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => {
      h.fromCalls.push(table)
      throw new Error(`the route itself must not query ${table} for an echo`)
    },
    rpc: () => {
      throw new Error('no RPC for an echo')
    },
  }),
}))
vi.mock('@/lib/automations/engine', () => ({ runAutomationsForTrigger: vi.fn(), resumeAwaitingReply: vi.fn() }))
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: vi.fn() }))
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: vi.fn() }))
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn() }))
vi.mock('@/lib/whatsapp/message-status-sync', () => ({ applyMessageStatus: vi.fn(async () => []), applyPendingMessageStatuses: vi.fn(async () => []) }))
vi.mock('@/lib/sdc/message-echoes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sdc/message-echoes')>()),
  handleMessageEchoes: vi.fn(async () => ['recorded']),
}))

import { POST } from './route'
import { handleMessageEchoes } from '@/lib/sdc/message-echoes'
import { applyInboundConsentKeyword } from '@/lib/sdc/consent'
import { runAutomationsForTrigger, resumeAwaitingReply } from '@/lib/automations/engine'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply'
import { applyMessageStatus } from '@/lib/whatsapp/message-status-sync'

const SECRET = 'test-meta-app-secret' // vitest.config.ts META_APP_SECRET

const echoEntry = {
  id: '102290129340398',
  changes: [
    {
      field: 'smb_message_echoes',
      value: {
        messaging_product: 'whatsapp',
        metadata: { display_phone_number: '15550783881', phone_number_id: '106540352242922' },
        contacts: [{ wa_id: '16505551234', user_id: 'US.13491208655302741918' }],
        message_echoes: [
          { from: '15550783881', to: '16505551234', to_user_id: 'US.13491208655302741918', id: 'wamid.e1', timestamp: '1739321024', type: 'text', text: { body: 'STOP' } },
        ],
      },
    },
  ],
}

async function deliver(body: string, signature: string) {
  const res = await POST(
    new Request('http://localhost/api/whatsapp/webhook', { method: 'POST', headers: { 'x-hub-signature-256': signature }, body }),
  )
  for (const cb of h.afterCallbacks.splice(0)) await cb()
  return res as unknown as { status: number }
}
const sign = (body: string, secret = SECRET) => `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`

const fetchMock = vi.fn()
beforeEach(() => {
  h.fromCalls.length = 0
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

describe('smb_message_echoes webhook', () => {
  it('rejects an invalid signature before anything is processed', async () => {
    const body = JSON.stringify({ entry: [echoEntry] })
    const res = await deliver(body, sign(body, 'some-other-secret'))
    expect(res.status).toBe(401)
    expect(handleMessageEchoes).not.toHaveBeenCalled()
  })

  it('hands a signed echo to the echo recorder with the WABA id, and runs nothing customer-facing', async () => {
    const body = JSON.stringify({ entry: [echoEntry] })
    const res = await deliver(body, sign(body))
    expect(res.status).toBe(200)
    expect(handleMessageEchoes).toHaveBeenCalledTimes(1)
    const [, change] = vi.mocked(handleMessageEchoes).mock.calls[0]
    expect(change.wabaId).toBe('102290129340398')
    expect(change.value.message_echoes?.[0]).toMatchObject({ id: 'wamid.e1', to: '16505551234' })

    // An echoed "STOP" is the business's own text: no consent change.
    expect(applyInboundConsentKeyword).not.toHaveBeenCalled()
    expect(dispatchInboundToFlows).not.toHaveBeenCalled()
    expect(resumeAwaitingReply).not.toHaveBeenCalled()
    expect(runAutomationsForTrigger).not.toHaveBeenCalled()
    expect(dispatchInboundToAiReply).not.toHaveBeenCalled()
    expect(applyMessageStatus).not.toHaveBeenCalled()
    expect(h.fromCalls).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
