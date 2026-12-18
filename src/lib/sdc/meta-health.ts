// ============================================================
// KareOps Connect (SDC Phase 5): is the account's Meta access token
// still accepted? One read-only Graph call (the phone number's public
// fields), cached per account so callers cannot turn it into frequent
// Meta traffic:
//   - a healthy answer is reused for 10 minutes;
//   - a failed answer for 1 minute;
//   - `refresh` bypasses the cache only when the cached answer is older
//     than 1 minute.
// Never returns the token, the phone number id or Meta's message text.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { MetaApiError, verifyPhoneNumber } from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';

export type MetaHealthStatus = 'ok' | 'auth_failed' | 'not_configured' | 'error' | 'unavailable';

export interface MetaHealth {
  status: MetaHealthStatus;
  meta_code: number | null;
  meta_subcode: number | null;
  checked_at: string;
  message: string;
}

export const HEALTH_TTL_OK_MS = 10 * 60_000;
export const HEALTH_TTL_FAILED_MS = 60_000;
export const HEALTH_MIN_REFRESH_MS = 60_000;

// Graph error codes for an access token that is expired, revoked, or lacks
// permission (190 OAuthException, 102 session, 10/200 permission).
const AUTH_CODES = new Set([190, 102, 10, 200]);

const MESSAGES: Record<MetaHealthStatus, string> = {
  ok: 'Meta accepted the WhatsApp access token.',
  auth_failed:
    'Meta refused the WhatsApp access token (expired, revoked or missing permission). Generate a new token in Meta Business settings and save it in Settings → WhatsApp.',
  not_configured: 'No WhatsApp number is connected to this account.',
  error: 'Meta refused the request for this WhatsApp number. Check the phone number id in Settings → WhatsApp.',
  unavailable: 'Meta could not be reached. Try again later.',
};

/** Pure: an error from the Graph call → a health status. */
export function classifyMetaHealthError(err: unknown): Pick<MetaHealth, 'status' | 'meta_code' | 'meta_subcode'> {
  if (err instanceof MetaApiError) {
    const code = Number.isInteger(err.code) ? err.code : null;
    const subcode = Number.isInteger(err.subcode) ? err.subcode : null;
    if (err.httpStatus === 401 || (code !== null && AUTH_CODES.has(code))) return { status: 'auth_failed', meta_code: code, meta_subcode: subcode };
    if (err.httpStatus >= 400 && err.httpStatus < 500) return { status: 'error', meta_code: code, meta_subcode: subcode };
  }
  return { status: 'unavailable', meta_code: null, meta_subcode: null };
}

const cache = new Map<string, { at: number; health: MetaHealth }>();

export function _resetMetaHealthCache(): void {
  cache.clear();
}

export async function getMetaHealth(
  db: SupabaseClient,
  accountId: string,
  { refresh = false, now = Date.now(), probe = verifyPhoneNumber }: { refresh?: boolean; now?: number; probe?: typeof verifyPhoneNumber } = {},
): Promise<MetaHealth & { cached: boolean }> {
  const hit = cache.get(accountId);
  if (hit) {
    const age = now - hit.at;
    const ttl = hit.health.status === 'ok' ? HEALTH_TTL_OK_MS : HEALTH_TTL_FAILED_MS;
    if (age < ttl && !(refresh && age >= HEALTH_MIN_REFRESH_MS)) return { ...hit.health, cached: true };
  }

  const done = (part: Pick<MetaHealth, 'status' | 'meta_code' | 'meta_subcode'>) => {
    const health: MetaHealth = { ...part, checked_at: new Date(now).toISOString(), message: MESSAGES[part.status] };
    cache.set(accountId, { at: now, health });
    return { ...health, cached: false };
  };

  const { data: config, error } = await db
    .from('whatsapp_config')
    .select('phone_number_id, access_token')
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) return done({ status: 'unavailable', meta_code: null, meta_subcode: null });
  const row = config as { phone_number_id: string | null; access_token: string | null } | null;
  if (!row?.phone_number_id || !row.access_token) return done({ status: 'not_configured', meta_code: null, meta_subcode: null });

  let accessToken: string;
  try {
    accessToken = decrypt(row.access_token);
  } catch {
    return done({ status: 'auth_failed', meta_code: null, meta_subcode: null });
  }
  try {
    await probe({ phoneNumberId: row.phone_number_id, accessToken });
    return done({ status: 'ok', meta_code: null, meta_subcode: null });
  } catch (err) {
    return done(classifyMetaHealthError(err));
  }
}
