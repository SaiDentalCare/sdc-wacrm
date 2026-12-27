// ============================================================
// KareOps Connect (SDC Phase 9F) — Flow session tokens.
//
// `sdcf1.<session uuid>.<expiry, unix seconds>.<HMAC-SHA256, base64url>` over the account, session, contact and
// expiry, keyed by SDC_META_FLOW_TOKEN_SECRET (at least 32 characters). Only its SHA-256 is stored. A token is
// accepted only while its signature, expiry and stored session (same hash, account, contact, live status) all
// agree, so a token from another account, contact or an ended session is refused (HTTP 427 at the endpoint).
// Deterministic for a session, so a retried send rebuilds the same token instead of minting a second one.
// ============================================================

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

type Env = Record<string, string | undefined>;

export const FLOW_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const TOKEN = /^sdcf1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(\d{10})\.([A-Za-z0-9_-]{43})$/;

export function flowTokenSecret(env: Env = process.env): string | null {
  const secret = env.SDC_META_FLOW_TOKEN_SECRET ?? '';
  return secret.length >= 32 ? secret : null;
}

export interface FlowTokenClaims { sessionId: string; accountId: string; contactId: string; expiresAt: Date }

function signature(claims: FlowTokenClaims, secret: string): string {
  const exp = Math.floor(claims.expiresAt.getTime() / 1000);
  return createHmac('sha256', secret).update(`sdcf1|${claims.accountId}|${claims.sessionId}|${claims.contactId}|${exp}`).digest('base64url');
}

export function issueFlowToken(claims: FlowTokenClaims, secret: string): string {
  return `sdcf1.${claims.sessionId}.${Math.floor(claims.expiresAt.getTime() / 1000)}.${signature(claims, secret)}`;
}

export function parseFlowToken(token: unknown): { sessionId: string; expiresAt: Date; signature: string } | null {
  if (typeof token !== 'string') return null;
  const match = TOKEN.exec(token);
  return match ? { sessionId: match[1], expiresAt: new Date(Number(match[2]) * 1000), signature: match[3] } : null;
}

export function flowTokenValid(token: string, claims: Omit<FlowTokenClaims, 'expiresAt'>, secret: string, now = new Date()): boolean {
  const parsed = parseFlowToken(token);
  if (!parsed || parsed.sessionId !== claims.sessionId || parsed.expiresAt.getTime() <= now.getTime()) return false;
  const expected = Buffer.from(signature({ ...claims, expiresAt: parsed.expiresAt }, secret));
  const presented = Buffer.from(parsed.signature);
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}

export function flowTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
