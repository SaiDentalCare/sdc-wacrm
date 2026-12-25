// ============================================================
// KareOps Connect (SDC W1, dashboard) — browser side of idempotent
// manual sends. Safe to import from client components.
//
//   claimDashboardSend(body)  drops an identical send while one is in
//                             flight or just finished (double clicks,
//                             double Enter, re-submitted modals);
//   postDashboardSend(body)   POSTs /api/whatsapp/send with ONE
//                             Idempotency-Key per send action and reuses
//                             it for network retries, so a retry can
//                             only ever replay the first attempt.
//
// It never retries a definite answer. `outcome_unknown` (the message
// may have been delivered) is returned to the caller as-is: a person
// decides whether to send again, as a new action with a new key.
// ============================================================

export const DASHBOARD_SEND_URL = '/api/whatsapp/send';

/** Identical sends within this window after a claim are dropped. */
const DUPLICATE_WINDOW_MS = 1_500;
const MAX_ATTEMPTS = 3;
const MAX_WAIT_MS = 5_000;

export function newSendKey(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  // randomUUID needs a secure context; getRandomValues does not.
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .map((k) => [k, stable((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

export function sendFingerprint(body: Record<string, unknown>): string {
  return JSON.stringify(stable(body));
}

const recent = new Map<string, { inFlight: boolean; until: number }>();

export interface SendTicket {
  /** Call when the request settles (success or failure). */
  release: () => void;
}

/**
 * Claim the right to send `body`. Returns null when an identical send is
 * still in flight or was claimed within the duplicate window: the caller
 * must then do nothing (no optimistic bubble, no request).
 */
export function claimDashboardSend(body: Record<string, unknown>, now: () => number = Date.now): SendTicket | null {
  const fp = sendFingerprint(body);
  const t = now();
  for (const [k, v] of recent) if (!v.inFlight && v.until <= t) recent.delete(k);
  const existing = recent.get(fp);
  if (existing && (existing.inFlight || existing.until > t)) return null;
  const entry = { inFlight: true, until: t + DUPLICATE_WINDOW_MS };
  recent.set(fp, entry);
  return {
    release: () => {
      entry.inFlight = false;
      if (entry.until <= now() && recent.get(fp) === entry) recent.delete(fp);
    },
  };
}

/** Test hook. */
export function resetDashboardSendGuard(): void {
  recent.clear();
}

function retryAfterMs(res: Response): number {
  const seconds = Number(res.headers.get('Retry-After'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_WAIT_MS) : 1_000;
}

async function responseCode(res: Response): Promise<string | null> {
  try {
    const body = (await res.clone().json()) as { code?: unknown };
    return typeof body?.code === 'string' ? body.code : null;
  } catch {
    return null;
  }
}

export interface PostOptions {
  fetchImpl?: typeof fetch;
  key?: string;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * POST a dashboard send with an Idempotency-Key. Retries, with the same
 * key, only when the request may not have arrived (a network error) or the
 * server says the first attempt is still running (409
 * idempotency_in_progress). Every other response is returned unchanged.
 * Throws the last network error when every attempt failed to connect.
 */
export async function postDashboardSend(body: Record<string, unknown>, opts: PostOptions = {}): Promise<Response> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const key = opts.key ?? newSendKey();
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(DASHBOARD_SEND_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify(body),
      });
    } catch (err) {
      lastError = err;
      if (attempt < MAX_ATTEMPTS) await sleep(500 * attempt);
      continue;
    }
    if (res.status === 409 && attempt < MAX_ATTEMPTS && (await responseCode(res)) === 'idempotency_in_progress') {
      await sleep(retryAfterMs(res));
      continue;
    }
    return res;
  }
  throw new SendUnconfirmedError(lastError);
}

/** Every attempt lost the connection: the first may still have arrived. */
export class SendUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super('Connection lost: the message may have been sent. Check the conversation before sending it again.', { cause });
    this.name = 'SendUnconfirmedError';
  }
}
/** These responses confirm that this attempt was refused before submission. */
export function isRejectedDashboardSend(status: number, code?: string) {
  return [400, 401, 403, 404, 422, 429].includes(status) ||
    code === 'consent_unavailable' || code === 'service_window_unverified';
}
