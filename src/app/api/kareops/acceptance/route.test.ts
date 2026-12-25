import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from './route'

const account = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const contactId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const { requireRole, consent, applyStatus, adminDb } = vi.hoisted(() => ({
  requireRole: vi.fn(), consent: vi.fn(), applyStatus: vi.fn(), adminDb: vi.fn(),
}))
vi.mock('@/lib/auth/account', () => ({ requireRole, toErrorResponse: () => new Response(null, { status: 403 }) }))
vi.mock('@/lib/sdc/consent', () => ({ assertContactCanReceive: consent }))
vi.mock('@/lib/whatsapp/message-status-sync', () => ({ applyMessageStatus: applyStatus }))
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: adminDb }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: vi.fn(), RATE_LIMITS: {} }))

function request(body: object) {
  return new Request('https://dev-connect.saidentalcare.in/api/kareops/acceptance', { method: 'POST', body: JSON.stringify(body) })
}

describe('operator simulation checks', () => {
  let rows: Record<string, unknown>
  const filters = vi.fn()
  const from = vi.fn((table: string) => {
    const builder = {
      eq(column: string, value: string) { filters(table, column, value); return builder },
      select() { return builder },
      in() { return Promise.resolve({ data: rows[table], error: null }) },
      maybeSingle() { return Promise.resolve({ data: rows[table], error: null }) },
    }
    return builder
  })

  beforeEach(() => {
    vi.clearAllMocks()
    rows = {}
    requireRole.mockResolvedValue({ userId: 'operator', accountId: account, supabase: { from } })
    adminDb.mockReturnValue({ from })
    for (const [name, value] of Object.entries({
      SDC_ENV: 'development', NODE_ENV: 'production', SDC_WHATSAPP_ACCEPTANCE: 'simulation', SDC_MESSAGING_ENABLED: 'true',
      KAREOPS_TEST_ACCOUNT_ID: account, KAREOPS_TEST_PHONE_NUMBER_ID: '1', KAREOPS_TEST_WABA_ID: '2',
      KAREOPS_TEST_RECIPIENTS: '+919800000001', KAREOPS_SIMULATE_BROADCAST: 'true', KAREOPS_SIMULATE_SCHEDULED: 'true',
      KAREOPS_SIMULATE_STATUS: 'true', KAREOPS_SIMULATION_TEMPLATES: 'utility:synthetic:en_US',
    })) vi.stubEnv(name, value)
  })

  afterEach(() => vi.unstubAllEnvs())

  it('refuses a disabled stage or a production session without querying records', async () => {
    expect((await POST(request({ stage: 'internal_flow', id }))).status).toBe(403)
    vi.stubEnv('SDC_ENV', 'production')
    expect((await POST(request({ stage: 'scheduled', id }))).status).toBe(403)
    expect(from).not.toHaveBeenCalled()
    expect(adminDb).not.toHaveBeenCalled()
    expect(requireRole).toHaveBeenCalledWith('admin')
  })

  it('checks a single due execution with consent and an exact phone without claiming it', async () => {
    rows = {
      automation_pending_executions: { status: 'pending', run_at: '2020-01-01T00:00:00Z', contact_id: contactId },
      contacts: { id: contactId, phone: '919800000001' },
    }
    expect(await (await POST(request({ stage: 'scheduled', id }))).json()).toEqual({ simulated: true, status: 'pending', due: true })
    expect(filters).toHaveBeenCalledWith('automation_pending_executions', 'account_id', account)
    expect(consent).toHaveBeenCalledWith(account, contactId, { requireOptIn: true })
    rows.contacts = { id: contactId, phone: '919800000002' }
    expect((await POST(request({ stage: 'scheduled', id }))).status).toBe(403)
  })

  it('previews a bounded broadcast with synced approval and deduplicates recipients', async () => {
    rows = {
      message_templates: { name: 'synthetic', category: 'UTILITY', language: 'en_US', status: 'APPROVED' },
      contacts: [{ id: contactId, phone: '919800000001' }],
    }
    expect(await (await POST(request({ stage: 'broadcast', id, text: `${contactId},${contactId}` }))).json()).toEqual({
      simulated: true, approvedRecipients: 1, duplicateRecipients: 1,
    })
    expect((await POST(request({ stage: 'broadcast', id, text: Array(6).fill(contactId).join(',') }))).status).toBe(400)
    rows.contacts = []
    expect((await POST(request({ stage: 'broadcast', id, text: contactId }))).status).toBe(404)
  })

  it('advances only simulated message IDs and rejects actual provider messages', async () => {
    const conversation = { contact: { id: contactId, phone: '919800000001' } }
    rows.messages = { message_id: 'wamid.real', conversation }
    expect((await POST(request({ stage: 'status', id, status: 'delivered' }))).status).toBe(404)
    expect(applyStatus).not.toHaveBeenCalled()
    rows.messages = { message_id: 'simulated:fake', conversation }
    applyStatus.mockResolvedValue([{ id }])
    expect(await (await POST(request({ stage: 'status', id, status: 'read' }))).json()).toEqual({ simulated: true, advanced: 1 })
    expect(applyStatus).toHaveBeenCalledWith(expect.anything(), account, expect.objectContaining({ wamid: 'simulated:fake', status: 'read' }))
  })
})
