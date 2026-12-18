import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  SOUND_CLAIM_PREFIX,
  SOUND_MAX_AGE_MS,
  SOUND_PREF_PREFIX,
  SOUND_THROTTLE_MS,
  confirmSoundClaim,
  readSoundPref,
  shouldPlaySound,
  soundClaimKey,
  soundKindFor,
  soundPrefKey,
  tryClaimSound,
  writeSoundPref,
  type SoundCandidate,
} from "./notification-sound";

const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const row = (over: Partial<SoundCandidate> = {}): SoundCandidate => ({
  id: "m-1",
  sender_type: "customer",
  sdc_origin: null,
  created_at: iso(1_000),
  ...over,
});

class MemoryStorage {
  map = new Map<string, string>();
  getItem(key: string) {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

describe("which messages make a sound", () => {
  it("plays for incoming customer messages", () => {
    expect(soundKindFor(row())).toBe("incoming");
  });

  it("plays for WhatsApp Business app echoes (agent rows with sdc_origin business_app)", () => {
    expect(soundKindFor(row({ sender_type: "agent", sdc_origin: "business_app" }))).toBe("business_app_echo");
  });

  it("stays silent for inbox, dental-app/API and automated outgoing messages", () => {
    // Inbox sends and API sends (the dental app included) are agent rows without the echo origin.
    expect(soundKindFor(row({ sender_type: "agent", sdc_origin: null }))).toBeNull();
    expect(soundKindFor(row({ sender_type: "agent", sdc_origin: "cloud_api" }))).toBeNull();
    expect(soundKindFor(row({ sender_type: "agent", sdc_origin: undefined }))).toBeNull();
    // Automations, flows and the AI auto-reply insert bot rows.
    expect(soundKindFor(row({ sender_type: "bot", sdc_origin: null }))).toBeNull();
    expect(soundKindFor(row({ sender_type: "bot", sdc_origin: "business_app" }))).toBeNull();
  });

  it("ignores duplicate events for the same message id", () => {
    const seen = new Map<string, number>();
    expect(shouldPlaySound(row(), { seen, now: NOW })).toBe("incoming");
    expect(shouldPlaySound(row(), { seen, now: NOW + 5_000 })).toBeNull();
    expect(shouldPlaySound(row({ id: "m-2" }), { seen, now: NOW + 5_000 })).toBe("incoming");
  });

  it("ignores historical rows (backfills, history sync, late replays)", () => {
    const seen = new Map<string, number>();
    expect(shouldPlaySound(row({ created_at: iso(SOUND_MAX_AGE_MS + 1) }), { seen, now: NOW })).toBeNull();
    // A replay of that silent row stays silent.
    expect(shouldPlaySound(row({ created_at: iso(1_000) }), { seen, now: NOW })).toBeNull();
    // Slight lateness or clock skew still plays; a missing time is treated as live.
    expect(shouldPlaySound(row({ id: "late", created_at: iso(3 * 60_000) }), { seen, now: NOW })).toBe("incoming");
    expect(shouldPlaySound(row({ id: "skew", created_at: iso(-30_000) }), { seen, now: NOW })).toBe("incoming");
    expect(shouldPlaySound(row({ id: "no-time", created_at: null }), { seen, now: NOW })).toBe("incoming");
  });

  it("does not record silent kinds and prunes old ids", () => {
    const seen = new Map<string, number>([["old", NOW - 2 * SOUND_MAX_AGE_MS]]);
    expect(shouldPlaySound(row({ id: "api", sender_type: "agent" }), { seen, now: NOW })).toBeNull();
    expect(seen.has("api")).toBe(false);
    shouldPlaySound(row({ id: "new" }), { seen, now: NOW });
    expect(seen.has("old")).toBe(false);
  });
});

describe("preference (per user and workspace, default on)", () => {
  it("is keyed by user and workspace and needs both", () => {
    expect(soundPrefKey("u1", "acc1")).toBe(`${SOUND_PREF_PREFIX}:u1:acc1`);
    expect(soundPrefKey("u1", null)).toBeNull();
    expect(soundPrefKey(null, "acc1")).toBeNull();
    expect(soundClaimKey("u1", "acc1")).toBe(`${SOUND_CLAIM_PREFIX}:u1:acc1`);
  });

  it("defaults to on, and an explicit off only affects that user and workspace", () => {
    const storage = new MemoryStorage();
    const a = soundPrefKey("u1", "acc1");
    const b = soundPrefKey("u1", "acc2");
    const c = soundPrefKey("u2", "acc1");
    expect(readSoundPref(a, storage)).toBe(true);
    writeSoundPref(a, false, storage);
    expect(readSoundPref(a, storage)).toBe(false);
    expect(readSoundPref(b, storage)).toBe(true);
    expect(readSoundPref(c, storage)).toBe(true);
    writeSoundPref(a, true, storage);
    expect(readSoundPref(a, storage)).toBe(true);
  });

  it("is off while user or workspace is unknown, and survives unreadable storage", () => {
    expect(readSoundPref(null, new MemoryStorage())).toBe(false);
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    expect(readSoundPref("k", broken)).toBe(true);
    expect(() => writeSoundPref("k", false, broken)).not.toThrow();
  });
});

describe("one sound across browser tabs", () => {
  const key = soundClaimKey("u1", "acc1");

  it("only the tab whose claim is the latest plays", () => {
    const storage = new MemoryStorage();
    expect(tryClaimSound(storage, key, { id: "m-1", tab: "A", at: NOW })).toBe(true);
    // Tab B read before A's write landed, so it claimed too; the last writer wins.
    storage.setItem(key!, JSON.stringify({ id: "m-1", tab: "B", at: NOW }));
    expect(confirmSoundClaim(storage, key, { id: "m-1", tab: "A" })).toBe(false);
    expect(confirmSoundClaim(storage, key, { id: "m-1", tab: "B" })).toBe(true);
  });

  it("a tab that sees an existing claim for the message, or any recent claim, stands down", () => {
    const storage = new MemoryStorage();
    expect(tryClaimSound(storage, key, { id: "m-1", tab: "A", at: NOW })).toBe(true);
    expect(tryClaimSound(storage, key, { id: "m-1", tab: "B", at: NOW + 10 })).toBe(false);
    // A burst: another message inside the throttle window is not a second sound.
    expect(tryClaimSound(storage, key, { id: "m-2", tab: "B", at: NOW + SOUND_THROTTLE_MS - 1 })).toBe(false);
    expect(tryClaimSound(storage, key, { id: "m-3", tab: "B", at: NOW + SOUND_THROTTLE_MS + 1 })).toBe(true);
  });

  it("workspaces do not share claims", () => {
    const storage = new MemoryStorage();
    expect(tryClaimSound(storage, soundClaimKey("u1", "acc1"), { id: "m-1", tab: "A", at: NOW })).toBe(true);
    expect(tryClaimSound(storage, soundClaimKey("u1", "acc2"), { id: "m-9", tab: "A", at: NOW })).toBe(true);
  });

  it("without storage each tab decides alone", () => {
    expect(tryClaimSound(null, key, { id: "m-1", tab: "A", at: NOW })).toBe(true);
    expect(confirmSoundClaim(null, key, { id: "m-1", tab: "A" })).toBe(true);
  });
});

describe("wiring", () => {
  const source = readFileSync(join(process.cwd(), "src/hooks/use-browser-notifications.ts"), "utf8");

  it("reuses the existing messages channel: no additional Realtime subscription", () => {
    expect(source.match(/\.channel\(/g)).toHaveLength(1);
    expect(source).toContain('.channel("browser-notifications")');
    expect(source).toMatch(/event: "INSERT", schema: "public", table: "messages"/);
    expect(source).not.toMatch(/\.from\("messages"\)/);
  });

  it("tears the channel and audio down with the user and workspace", () => {
    expect(source).toContain("}, [listening, router, userId, accountId]);");
    expect(source).toContain("}, [soundEnabled, userId, accountId]);");
    expect(source).toContain("player.dispose();");
    expect(source).toContain("supabase.removeChannel(channel);");
  });
});
