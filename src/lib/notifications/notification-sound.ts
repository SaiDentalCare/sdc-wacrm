import type { SenderType } from "@/types";

/**
 * KareOps Connect: notification sound for new WhatsApp messages.
 *
 * Pure rules + storage helpers (no React, no audio), unit-tested in the
 * node vitest env. The hook in src/hooks/use-browser-notifications.ts
 * feeds the existing `messages` INSERT stream through `soundKindFor` /
 * `shouldPlaySound`, and coordinates browser tabs with `tryClaimSound` /
 * `confirmSoundClaim` so only one tab plays a given sound.
 *
 * A sound plays for exactly two kinds of rows:
 *  - a customer message (`sender_type = 'customer'`);
 *  - a message the business sent from the WhatsApp Business app, recorded
 *    from `smb_message_echoes` (`sender_type = 'agent'`,
 *    `sdc_origin = 'business_app'`).
 * Everything else is silent: inbox sends, dental-app and other API sends
 * (agent rows without that origin), automations and bots (`bot`), and
 * status changes (those are UPDATEs, never INSERTs).
 */

export type SoundKind = "incoming" | "business_app_echo";

/** The subset of a `messages` row the decision needs. */
export interface SoundCandidate {
  id: string;
  sender_type: SenderType | string;
  sdc_origin?: string | null;
  created_at?: string | null;
}

/** At most one sound per this window, across all tabs of the browser. */
export const SOUND_THROTTLE_MS = 1_500;
/**
 * Rows older than this when they arrive are history (a backfill, a
 * coexistence history sync, a late replay) and stay silent. Generous so
 * a slightly late webhook or a skewed clock still chimes.
 */
export const SOUND_MAX_AGE_MS = 10 * 60_000;
/** Message ids already handled in this tab are kept this long. */
export const SOUND_DEDUPE_MS = SOUND_MAX_AGE_MS;
/** How long a tab waits before checking that its claim survived. */
export const SOUND_CLAIM_SETTLE_MS = 60;

export function soundKindFor(msg: SoundCandidate): SoundKind | null {
  if (msg.sender_type === "customer") return "incoming";
  if (msg.sender_type === "agent" && msg.sdc_origin === "business_app") {
    return "business_app_echo";
  }
  return null;
}

export interface ShouldPlayOptions {
  /** Message ids already handled → when. Mutated in place and pruned. */
  seen: Map<string, number>;
  now?: number;
}

/**
 * Whether a live `messages` INSERT deserves a sound in this tab: right
 * kind, not seen before (Realtime can replay on reconnect), not history.
 * Records every candidate id so a replay of a silent row stays silent.
 */
export function shouldPlaySound(
  msg: SoundCandidate,
  opts: ShouldPlayOptions,
): SoundKind | null {
  const kind = soundKindFor(msg);
  if (!kind || !msg.id) return null;

  const now = opts.now ?? Date.now();
  for (const [id, at] of opts.seen) {
    if (now - at > SOUND_DEDUPE_MS) opts.seen.delete(id);
  }
  if (opts.seen.has(msg.id)) return null;
  opts.seen.set(msg.id, now);

  const created = msg.created_at ? Date.parse(msg.created_at) : NaN;
  if (Number.isFinite(created) && now - created > SOUND_MAX_AGE_MS) return null;
  return kind;
}

// ---------------------------------------------------------------------
// Preference: per user and workspace, in localStorage, on by default.
// ---------------------------------------------------------------------

export const SOUND_PREF_PREFIX = "kareops:notification-sound";
/** Same-tab change signal (`storage` events only reach other tabs). */
export const SOUND_PREF_CHANGE_EVENT = "kareops:notification-sound-change";
export const SOUND_CLAIM_PREFIX = "kareops:notification-sound-claim";

type StringStorage = Pick<Storage, "getItem" | "setItem">;

/** Null until both the user and the workspace are known. */
export function soundPrefKey(userId?: string | null, accountId?: string | null): string | null {
  if (!userId || !accountId) return null;
  return `${SOUND_PREF_PREFIX}:${userId}:${accountId}`;
}

export function soundClaimKey(userId?: string | null, accountId?: string | null): string | null {
  if (!userId || !accountId) return null;
  return `${SOUND_CLAIM_PREFIX}:${userId}:${accountId}`;
}

const browserStorage = (): StringStorage | null => {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

/** On by default; only an explicit "0" turns it off. Unknown key → off. */
export function readSoundPref(key: string | null, storage: StringStorage | null = browserStorage()): boolean {
  if (!key) return false;
  try {
    return storage?.getItem(key) !== "0";
  } catch {
    // Private-browsing / sandboxed storage: keep the default.
    return true;
  }
}

export function writeSoundPref(key: string | null, enabled: boolean, storage: StringStorage | null = browserStorage()): void {
  if (!key) return;
  try {
    storage?.setItem(key, enabled ? "1" : "0");
  } catch {
    // Best-effort; the change event below still applies it to this page.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SOUND_PREF_CHANGE_EVENT));
  }
}

/** For `useSyncExternalStore`: this tab (custom event) and other tabs (`storage`). */
export function subscribeSoundPref(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key.startsWith(SOUND_PREF_PREFIX)) onChange();
  };
  window.addEventListener(SOUND_PREF_CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(SOUND_PREF_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

// ---------------------------------------------------------------------
// One sound per message across tabs.
//
// Every open tab receives the same Realtime INSERT. A tab that can play
// (preference on, audio unlocked) writes a claim { id, tab, at } to one
// localStorage key, waits SOUND_CLAIM_SETTLE_MS, and plays only if its
// claim is still the latest. A claim younger than SOUND_THROTTLE_MS (for
// this or any other message) makes other tabs stand down, which also
// throttles bursts. Without usable storage each tab decides alone.
// ---------------------------------------------------------------------

interface SoundClaim {
  id: string;
  tab: string;
  at: number;
}

function readClaim(storage: StringStorage, key: string): SoundClaim | null {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SoundClaim>;
    if (typeof parsed.id !== "string" || typeof parsed.tab !== "string" || typeof parsed.at !== "number") return null;
    return parsed as SoundClaim;
  } catch {
    return null;
  }
}

export function tryClaimSound(
  storage: StringStorage | null,
  key: string | null,
  claim: SoundClaim,
): boolean {
  if (!storage || !key) return true;
  const latest = readClaim(storage, key);
  if (latest && (latest.id === claim.id || Math.abs(claim.at - latest.at) < SOUND_THROTTLE_MS)) return false;
  try {
    storage.setItem(key, JSON.stringify(claim));
  } catch {
    return true;
  }
  return true;
}

export function confirmSoundClaim(
  storage: StringStorage | null,
  key: string | null,
  claim: Pick<SoundClaim, "id" | "tab">,
): boolean {
  if (!storage || !key) return true;
  const latest = readClaim(storage, key);
  // Storage became unreadable after a successful claim: play rather than
  // lose the sound.
  if (!latest) return true;
  return latest.id === claim.id && latest.tab === claim.tab;
}

export { browserStorage as notificationSoundStorage };
