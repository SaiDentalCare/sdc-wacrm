import { beforeEach, describe, expect, it, vi } from 'vitest'

// KareOps Connect (SDC Phase 6A.1): session-authenticated webhook
// management. Supabase is a small chain fake; nothing touches a database.

type Call = { table: string; op: string; payload?: unknown; filters: [string, unknown][] }

const h = vi.hoisted(() => ({
  role: 'admin' as string,
  calls: [] as Call[],
  result: { data: null as unknown, error: null as unknown, count: 0 as number | null },
  rateOk: true,
}))

function chain(table: string) {
  const call: Call = { table, op: 'select', filters: [] }
  h.calls.push(call)
  const self: Record<string, unknown> = {}
  const done = () => Promise.resolve(h.result)
  Object.assign(self, {
    select: (_cols: string, opts?: { head?: boolean }) => {
      if (opts?.head) call.op = 'count'
      return self
    },
    insert: (payload: unknown) => ((call.op = 'insert'), (call.payload = payload), self),
    update: (payload: unknown) => ((call.op = 'update'), (call.payload = payload), self),
    delete: () => ((call.op = 'delete'), self),
    eq: (col: string, val: unknown) => (call.filters.push([col, val]), self),
    order: () => done(),
    single: done,
    maybeSingle: done,
    then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => done().then(res, rej),
  })
  return self
}

vi.mock('@/lib/auth/account', () => ({
  requireRole: vi.fn(async () => {
    if (h.role !== 'admin' && h.role !== 'owner') {
      const err = new Error('forbidden') as Error & { status: number }
      err.status = 403
      throw err
    }
    return { userId: 'user-1', accountId: 'acc-1', role: h.role, supabase: { from: chain } }
  }),
  toErrorResponse: vi.fn((err: { status?: number }) =>
    Response.json({ error: 'auth' }, { status: err?.status ?? 500 }),
  ),
}))

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: h.rateOk }),
  rateLimitResponse: () => Response.json({ error: 'limited' }, { status: 429 }),
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
}))

vi.mock('@/lib/webhooks/deliver', () => ({ MAX_CONSECUTIVE_FAILURES: 15 }))
vi.mock('@/lib/whatsapp/encryption', () => ({ encrypt: (v: string) => `enc(${v.length})` }))

import { GET, POST } from './route'
import { PATCH, DELETE } from './[id]/route'
import { POST as ROTATE } from './[id]/rotate/route'

const ID = '11111111-1111-4111-8111-111111111111'
const ROW = {
  id: ID,
  url: 'https://clinic.example.com/api/integrations/connect/webhook',
  events: ['sdc.contact.inbound'],
  is_active: true,
  last_delivery_at: null,
  failure_count: 0,
  created_at: '2026-12-01T00:00:00Z',
}
const params = { params: Promise.resolve({ id: ID }) }
const json = (body: unknown) =>
  new Request('http://local/api/account/webhooks', { method: 'POST', body: JSON.stringify(body) })

beforeEach(() => {
  h.role = 'admin'
  h.calls = []
  h.result = { data: null, error: null, count: 0 }
  h.rateOk = true
})

describe('GET /api/account/webhooks', () => {
  it('lists secret-free rows for an admin, scoped to the account', async () => {
    h.result.data = [{ ...ROW, secret: 'never' }]
    const res = await GET()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.maxConsecutiveFailures).toBe(15)
    expect(body.webhooks[0]).not.toHaveProperty('secret')
    expect(h.calls[0].filters).toContainEqual(['account_id', 'acc-1'])
  })

  it.each(['agent', 'viewer'])('refuses a %s', async (role) => {
    h.role = role
    const res = await GET()
    expect(res.status).toBe(403)
    expect(h.calls).toHaveLength(0)
  })
})

describe('POST /api/account/webhooks', () => {
  it('registers an endpoint, stores only ciphertext and reveals the secret once', async () => {
    h.result = { data: ROW, error: null, count: 1 }
    const res = await POST(json({ url: ROW.url, events: ['sdc.contact.inbound', 'contact.opted_out'] }))
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.secret).toMatch(/^whsec_/)
    const insert = h.calls.find((c) => c.op === 'insert')!
    const payload = insert.payload as Record<string, unknown>
    expect(payload.account_id).toBe('acc-1')
    expect(payload.created_by).toBe('user-1')
    expect(payload.secret).not.toBe(body.secret)
    expect(String(payload.secret)).toMatch(/^enc\(/)
  })

  it.each([
    ['http://clinic.example.com/hook', 'plain http'],
    ['https://localhost:4000/hook', 'localhost'],
    ['https://127.0.0.1/hook', 'loopback'],
    ['https://10.0.0.5/hook', 'private IP'],
    ['https://sdc.local/hook', '.local'],
    ['https://user:pw@clinic.example.com/hook', 'userinfo'],
  ])('rejects %s (%s) without writing', async (url) => {
    const res = await POST(json({ url, events: ['sdc.contact.inbound'] }))
    expect(res.status).toBe(400)
    expect(h.calls.some((c) => c.op === 'insert')).toBe(false)
  })

  it('rejects unknown or empty events', async () => {
    expect((await POST(json({ url: ROW.url, events: ['nope'] }))).status).toBe(400)
    expect((await POST(json({ url: ROW.url, events: [] }))).status).toBe(400)
  })

  it('caps the number of endpoints', async () => {
    h.result.count = 10
    const res = await POST(json({ url: ROW.url, events: ['sdc.contact.inbound'] }))
    expect(res.status).toBe(400)
    expect(h.calls.some((c) => c.op === 'insert')).toBe(false)
  })

  it('is rate limited', async () => {
    h.rateOk = false
    const res = await POST(json({ url: ROW.url, events: ['sdc.contact.inbound'] }))
    expect(res.status).toBe(429)
  })

  it('refuses a non-admin', async () => {
    h.role = 'agent'
    const res = await POST(json({ url: ROW.url, events: ['sdc.contact.inbound'] }))
    expect(res.status).toBe(403)
  })
})

describe('PATCH/DELETE /api/account/webhooks/{id}', () => {
  it('re-enabling clears the failure streak', async () => {
    h.result.data = ROW
    const res = await PATCH(json({ is_active: true }), params)
    expect(res.status).toBe(200)
    const update = h.calls.find((c) => c.op === 'update')!
    expect(update.payload).toEqual({ is_active: true, failure_count: 0 })
    expect(update.filters).toContainEqual(['account_id', 'acc-1'])
  })

  it('returns 404 for a foreign or malformed id', async () => {
    h.result.data = null
    expect((await PATCH(json({ is_active: false }), params)).status).toBe(404)
    const bad = { params: Promise.resolve({ id: 'x' }) }
    expect((await DELETE(new Request('http://local'), bad)).status).toBe(404)
  })

  it('rejects an empty update and a private URL', async () => {
    expect((await PATCH(json({}), params)).status).toBe(400)
    expect((await PATCH(json({ url: 'https://192.168.1.2/x' }), params)).status).toBe(400)
  })

  it('deletes an endpoint in the account', async () => {
    h.result.data = { id: ID }
    const res = await DELETE(new Request('http://local'), params)
    expect(await res.json()).toEqual({ id: ID, deleted: true })
    expect(h.calls[0].op).toBe('delete')
  })
})

describe('POST /api/account/webhooks/{id}/rotate', () => {
  it('stores a new encrypted secret and returns it once', async () => {
    h.result.data = ROW
    const res = await ROTATE(new Request('http://local'), params)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.secret).toMatch(/^whsec_/)
    expect(body.webhook).not.toHaveProperty('secret')
    const update = h.calls.find((c) => c.op === 'update')!
    expect(Object.keys(update.payload as object)).toEqual(['secret'])
  })

  it('refuses a non-admin', async () => {
    h.role = 'viewer'
    expect((await ROTATE(new Request('http://local'), params)).status).toBe(403)
  })
})
