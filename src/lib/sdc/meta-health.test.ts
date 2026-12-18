import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (s: string) => `plain:${s}`, encrypt: (s: string) => s }));

import { MetaApiError } from '@/lib/whatsapp/meta-api';
import {
  HEALTH_MIN_REFRESH_MS,
  HEALTH_TTL_FAILED_MS,
  HEALTH_TTL_OK_MS,
  _resetMetaHealthCache,
  classifyMetaHealthError,
  getMetaHealth,
} from './meta-health';

const db = (row: Record<string, unknown> | null) =>
  ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }) }) }) as unknown as SupabaseClient;
const CONFIG = { phone_number_id: '1234', access_token: 'enc' };
const expired = new MetaApiError('Error validating access token: Session has expired', { httpStatus: 401, code: 190, subcode: 463 });

beforeEach(() => _resetMetaHealthCache());

describe('classifyMetaHealthError', () => {
  it('names an expired, revoked or under-permitted token as auth_failed', () => {
    expect(classifyMetaHealthError(expired)).toEqual({ status: 'auth_failed', meta_code: 190, meta_subcode: 463 });
    expect(classifyMetaHealthError(new MetaApiError('x', { httpStatus: 403, code: 10 })).status).toBe('auth_failed');
    expect(classifyMetaHealthError(new MetaApiError('x', { httpStatus: 400, code: 100 })).status).toBe('error');
    expect(classifyMetaHealthError(new MetaApiError('x', { httpStatus: 503 })).status).toBe('unavailable');
    expect(classifyMetaHealthError(new TypeError('fetch failed')).status).toBe('unavailable');
  });
});

describe('getMetaHealth', () => {
  it('calls Meta at most once per TTL, and refresh is rate limited', async () => {
    const probe = vi.fn().mockResolvedValue({ id: '1234' });
    const t0 = 1_000_000;
    const first = await getMetaHealth(db(CONFIG), 'acct', { now: t0, probe });
    expect(first).toMatchObject({ status: 'ok', cached: false });
    expect(probe).toHaveBeenCalledWith({ phoneNumberId: '1234', accessToken: 'plain:enc' });
    expect((await getMetaHealth(db(CONFIG), 'acct', { now: t0 + 1000, probe, refresh: true })).cached).toBe(true);
    expect((await getMetaHealth(db(CONFIG), 'acct', { now: t0 + HEALTH_MIN_REFRESH_MS, probe, refresh: true })).cached).toBe(false);
    expect((await getMetaHealth(db(CONFIG), 'acct', { now: t0 + HEALTH_MIN_REFRESH_MS + HEALTH_TTL_OK_MS - 1, probe })).cached).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('reports an expired token without Meta text or the token, and rechecks a failure after a minute', async () => {
    const probe = vi.fn().mockRejectedValue(expired);
    const result = await getMetaHealth(db(CONFIG), 'acct', { now: 0, probe });
    expect(result).toMatchObject({ status: 'auth_failed', meta_code: 190, meta_subcode: 463 });
    expect(JSON.stringify(result)).not.toMatch(/Session has expired|plain:enc|1234/);
    expect((await getMetaHealth(db(CONFIG), 'acct', { now: HEALTH_TTL_FAILED_MS - 1, probe })).cached).toBe(true);
    expect((await getMetaHealth(db(CONFIG), 'acct', { now: HEALTH_TTL_FAILED_MS, probe })).cached).toBe(false);
  });

  it('is not_configured without a WhatsApp number and never calls Meta', async () => {
    const probe = vi.fn();
    expect((await getMetaHealth(db(null), 'acct', { probe })).status).toBe('not_configured');
    expect(probe).not.toHaveBeenCalled();
  });
});
