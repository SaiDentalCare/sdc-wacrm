import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  fetchAccountTemplates: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: mocks.requireApiKey }));
vi.mock('@/lib/settings/account-catalog', () => ({ fetchAccountTemplates: mocks.fetchAccountTemplates }));

import { GET } from './route';
import { ApiError } from '@/lib/api/v1/respond';

beforeEach(() => {
  mocks.requireApiKey.mockReset();
  mocks.fetchAccountTemplates.mockReset();
});

describe('GET /api/v1/templates', () => {
  it('requires messages:send and lists only the key account templates', async () => {
    mocks.requireApiKey.mockResolvedValue({ supabase: { db: 1 }, accountId: 'acct-1' });
    mocks.fetchAccountTemplates.mockResolvedValue([{ id: 't1', user_id: 'u', created_at: 'x', name: 'n', category: 'Utility', status: 'APPROVED', body_text: 'Hi {{1}}' }]);
    const res = await GET(new Request('https://x.test/api/v1/templates'));
    expect(mocks.requireApiKey).toHaveBeenCalledWith(expect.any(Request), 'messages:send');
    expect(mocks.fetchAccountTemplates).toHaveBeenCalledWith({ db: 1 }, 'acct-1');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0]).toMatchObject({ name: 'n', category: 'utility', status: 'APPROVED', body_param_count: 1 });
    expect(body.data[0].id).toBeUndefined();
  });

  it('maps a missing scope to the envelope and never reads templates', async () => {
    mocks.requireApiKey.mockRejectedValue(new ApiError('forbidden', "This API key is missing the 'messages:send' scope", 403));
    const res = await GET(new Request('https://x.test/api/v1/templates'));
    expect(res.status).toBe(403);
    expect(mocks.fetchAccountTemplates).not.toHaveBeenCalled();
  });
});
