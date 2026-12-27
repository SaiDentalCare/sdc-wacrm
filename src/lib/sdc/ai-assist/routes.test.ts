// SDC Phase 9G — route wiring: on an SDC deployment every provider path goes through the guarded
// pipeline or is refused; drafts are returned for review and never sent. Mocks only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  role: 'agent' as string,
  conversation: null as Record<string, unknown> | null,
  afterTasks: [] as Promise<unknown>[],
  saved: [] as Record<string, unknown>[],
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => { h.afterTasks.push(task()); },
}));
const scoped = {
  from: (table: string) => {
    const chain = {
      select: () => chain, eq: () => chain,
      maybeSingle: async () => ({ data: table === 'conversations' ? h.conversation : null, error: null }),
      update: () => ({ eq: async () => ({ error: null }) }),
      insert: async (row: Record<string, unknown>) => { h.saved.push(row); return { error: null }; },
    };
    return chain;
  },
};
vi.mock('@/lib/auth/account', () => ({
  requireRole: vi.fn(async (min: string) => {
    if (min === 'admin' && h.role === 'agent') throw new Error('forbidden');
    return { supabase: scoped, accountId: 'acct-session', userId: 'user-session', role: h.role };
  }),
  getCurrentAccount: vi.fn(async () => ({ supabase: scoped, accountId: 'acct-session', userId: 'user-session', role: h.role })),
  toErrorResponse: () => Response.json({ error: 'forbidden' }, { status: 403 }),
}));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => ({ name: 'service-role' }) }));
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => ({ name: 'service-role' }) }));
vi.mock('@/lib/ai/generate', () => ({ generateReply: vi.fn() }));
vi.mock('@/lib/ai/validate', () => ({ validateAiCredentials: vi.fn() }));
vi.mock('@/lib/ai/embeddings', () => ({ embedTexts: vi.fn() }));
vi.mock('@/lib/ai/usage', () => ({ logAiUsage: vi.fn(async () => undefined) }));
vi.mock('@/lib/ai/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/config')>()),
  loadAiConfig: vi.fn(async () => null),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v }));
vi.mock('@/lib/sdc/ai-assist/assist', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sdc/ai-assist/assist')>()),
  generateGuardedDraft: vi.fn(),
}));
vi.mock('@/lib/sdc/ai-assist/readiness', () => ({
  aiAssistAvailability: vi.fn(async () => ({ available: true, execution: 'mock', paused: false, features: { reply_suggestion: true, rewrite: false, translate: false } })),
  aiAssistOverview: vi.fn(async () => ({ blockers: [] })),
}));
vi.mock('@/lib/sdc/ai-assist/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sdc/ai-assist/config')>()),
  saveAiAssistSettings: vi.fn(async (_admin: unknown, accountId: string, userId: string, patch: Record<string, unknown>) => { h.saved.push({ accountId, userId, ...patch }); return true; }),
}));
vi.mock('@/lib/sdc/testing-mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sdc/testing-mode')>()),
  acceptanceSimulationEnabled: vi.fn(() => false),
  assertTestRecipient: vi.fn(),
}));

import { generateReply } from '@/lib/ai/generate';
import { loadAiConfig, loadEmbeddingsKey } from '@/lib/ai/config';
import { logAiUsage } from '@/lib/ai/usage';
import { validateAiCredentials } from '@/lib/ai/validate';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { AiAssistError, generateGuardedDraft } from '@/lib/sdc/ai-assist/assist';
import { saveAiAssistSettings } from '@/lib/sdc/ai-assist/config';
import { aiAssistOverview } from '@/lib/sdc/ai-assist/readiness';
import { acceptanceSimulationEnabled } from '@/lib/sdc/testing-mode';

import { POST as draft } from '@/app/api/ai/draft/route';
import { POST as playground } from '@/app/api/ai/playground/route';
import { POST as testKey } from '@/app/api/ai/test/route';
import { POST as saveConfig } from '@/app/api/ai/config/route';
import { GET as assistGet, PUT as assistPut } from '@/app/api/sdc/ai-assist/route';

const KEY = 'ai:11111111-2222-4333-8444-555555555555';
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('http://connect.test/api', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const json = async (res: Response) => ({ status: res.status, body: await res.json() });

beforeEach(() => {
  __resetRateLimitForTests();
  h.role = 'agent';
  h.afterTasks = [];
  h.saved = [];
  h.conversation = { id: 'conv-1', contact: { id: 'contact-1', phone: '919876543210' } };
  vi.stubEnv('SDC_ENV', 'development');
  vi.mocked(generateGuardedDraft).mockResolvedValue({
    draft: 'Reviewed text', mode: 'reply_suggestion', execution: 'mock', attemptId: 'attempt-1', provider: 'anthropic',
    model: 'claude-synthetic', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, settled: true,
  });
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/ai/draft on an SDC deployment', () => {
  it('uses the guarded pipeline with the session account and the request key, and returns the draft for review only', async () => {
    const res = await json(await draft(post({ conversation_id: 'conv-1', mode: 'rewrite', text: 'see u at 10', account_id: 'acct-forged' }, { 'Idempotency-Key': KEY })));
    expect(res).toEqual({ status: 200, body: { draft: 'Reviewed text', mode: 'reply_suggestion', execution: 'mock', review_required: true } });
    expect(vi.mocked(generateGuardedDraft)).toHaveBeenCalledWith(
      { db: scoped, admin: { name: 'service-role' } }, 'acct-session', 'user-session',
      { conversationId: 'conv-1', mode: 'rewrite', requestKey: KEY, text: 'see u at 10' },
    );
    expect(vi.mocked(generateReply)).not.toHaveBeenCalled();
    expect(vi.mocked(logAiUsage)).not.toHaveBeenCalled();
    expect(h.saved).toEqual([]);
  });

  it('records usage in the existing log only for external execution', async () => {
    vi.mocked(generateGuardedDraft).mockResolvedValueOnce({
      draft: 'x', mode: 'reply_suggestion', execution: 'external', attemptId: 'a', provider: 'openai', model: 'gpt-synthetic',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, settled: true,
    });
    await draft(post({ conversation_id: 'conv-1' }, { 'Idempotency-Key': KEY }));
    await Promise.all(h.afterTasks);
    expect(vi.mocked(logAiUsage)).toHaveBeenCalledWith({ name: 'service-role' }, expect.objectContaining({ accountId: 'acct-session', mode: 'draft', provider: 'openai' }));
  });

  it('refuses without a request key and maps pipeline refusals to their status and code', async () => {
    expect(await json(await draft(post({ conversation_id: 'conv-1' })))).toMatchObject({ status: 400, body: { code: 'idempotency_key_required' } });
    expect(vi.mocked(generateGuardedDraft)).not.toHaveBeenCalled();
    vi.mocked(generateGuardedDraft).mockRejectedValueOnce(new AiAssistError('ai_daily_budget_reached', 'The daily AI budget is reached.', 429));
    expect(await json(await draft(post({ conversation_id: 'conv-1' }, { 'Idempotency-Key': KEY })))).toEqual({
      status: 429, body: { error: 'The daily AI budget is reached.', code: 'ai_daily_budget_reached' },
    });
  });

  it('simulation stays provider-free and budget-free for every mode', async () => {
    vi.mocked(acceptanceSimulationEnabled).mockReturnValue(true);
    const res = await json(await draft(post({ conversation_id: 'conv-1', mode: 'translate', text: 'Call 9876543210', language: 'te' })));
    expect(res).toMatchObject({ status: 200, body: { draft: '[Simulated translation to Telugu] Call [phone]', simulated: true, review_required: true } });
    expect(vi.mocked(generateGuardedDraft)).not.toHaveBeenCalled();
    expect(vi.mocked(generateReply)).not.toHaveBeenCalled();
    vi.mocked(acceptanceSimulationEnabled).mockReturnValue(false);
  });
});

describe('/api/ai/draft upstream behaviour without SDC_ENV', () => {
  it('keeps the upstream path (no guarded pipeline)', async () => {
    vi.stubEnv('SDC_ENV', '');
    const res = await json(await draft(post({ conversation_id: 'conv-1' })));
    expect(res).toMatchObject({ status: 400, body: { code: 'ai_not_configured' } });
    expect(vi.mocked(generateGuardedDraft)).not.toHaveBeenCalled();
    expect(vi.mocked(loadAiConfig)).toHaveBeenCalled();
  });
});

describe('unbudgeted provider paths are refused on SDC deployments', () => {
  it('playground and key test refuse before any provider call', async () => {
    expect(await json(await playground(post({ messages: [{ role: 'user', content: 'hi' }] })))).toMatchObject({ status: 403, body: { code: 'external_ai_disabled' } });
    h.role = 'admin';
    expect(await json(await testKey(post({ provider: 'openai', model: 'gpt', api_key: 'sk-test' })))).toMatchObject({ status: 403, body: { code: 'external_ai_disabled' } });
    expect(vi.mocked(generateReply)).not.toHaveBeenCalled();
    expect(vi.mocked(validateAiCredentials)).not.toHaveBeenCalled();
  });

  it('saving the configuration makes no provider round trip, refuses embeddings and unapproved provider types', async () => {
    h.role = 'admin';
    expect((await saveConfig(post({ provider: 'openai_compatible', model: 'm', base_url: 'https://llm.example', api_key: 'k' }))).status).toBe(400);
    expect((await saveConfig(post({ provider: 'openai', model: 'gpt', api_key: 'k', embeddings_api_key: 'e' }))).status).toBe(400);
    const res = await saveConfig(post({ provider: 'anthropic', model: 'claude-synthetic', api_key: 'placeholder-key' }));
    expect(res.status).toBe(200);
    expect(vi.mocked(validateAiCredentials)).not.toHaveBeenCalled();
    expect(h.saved[0]).toMatchObject({ provider: 'anthropic', api_key: 'enc:placeholder-key' });
  });

  it('never loads an embeddings key', async () => {
    const db = { from: vi.fn() };
    expect(await loadEmbeddingsKey(db as never, 'acct-session')).toEqual({ key: null, corrupt: false });
    expect(db.from).not.toHaveBeenCalled();
  });
});

describe('/api/sdc/ai-assist', () => {
  it('is absent off SDC deployments', async () => {
    vi.stubEnv('SDC_ENV', '');
    expect((await assistGet()).status).toBe(404);
  });

  it('agents see availability only; admins also get the overview', async () => {
    expect(await json(await assistGet())).toEqual({ status: 200, body: { sdc: true, availability: expect.any(Object) } });
    expect(vi.mocked(aiAssistOverview)).not.toHaveBeenCalled();
    h.role = 'admin';
    expect((await json(await assistGet())).body).toHaveProperty('overview');
  });

  it('only admins change switches; only known booleans for the session account', async () => {
    const put = (body: unknown) => assistPut(new Request('http://connect.test/api', { method: 'PUT', body: JSON.stringify(body) }));
    expect((await put({ paused: true })).status).toBe(403);
    h.role = 'admin';
    expect((await put({ paused: 'yes' })).status).toBe(400);
    expect((await put({ account_id: 'acct-forged', paused: true })).status).toBe(400);
    expect((await put({ paused: true, rewrite: true })).status).toBe(200);
    expect(vi.mocked(saveAiAssistSettings)).toHaveBeenCalledTimes(1);
    expect(h.saved).toEqual([{ accountId: 'acct-session', userId: 'user-session', paused: true, rewrite: true }]);
  });
});
