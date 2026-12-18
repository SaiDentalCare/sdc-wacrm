import { afterEach, describe, expect, it, vi } from "vitest";

import { CHIME_NOTES, CHIME_PEAK_GAIN, createChimePlayer, playTestChime } from "./chime";

/** Minimal AudioContext stand-in that records what was scheduled. */
function fakeContext(initial: AudioContextState = "suspended", { resumeFails = false } = {}) {
  const started: number[] = [];
  const peaks: number[] = [];
  const ctx = {
    state: initial as AudioContextState,
    currentTime: 1,
    destination: {},
    closed: false,
    resume: vi.fn(async () => {
      if (resumeFails) throw new Error("not allowed");
      ctx.state = "running";
    }),
    close: vi.fn(async () => {
      ctx.closed = true;
      ctx.state = "closed";
    }),
    createOscillator: () => ({
      type: "",
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: (at: number) => started.push(at),
      stop: vi.fn(),
      onended: null as null | (() => void),
    }),
    createGain: () => ({
      gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: (v: number) => peaks.push(v) },
      connect: vi.fn(),
      disconnect: vi.fn(),
    }),
  };
  return { ctx, started, peaks };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("chime player", () => {
  it("creates no audio before a gesture and plays nothing while locked", () => {
    const factory = vi.fn(() => fakeContext().ctx as never);
    const player = createChimePlayer(factory);
    expect(player.isReady()).toBe(false);
    expect(player.play()).toBe(false);
    expect(factory).not.toHaveBeenCalled();
  });

  it("plays a short, quiet two-note chime once unlocked", async () => {
    const fake = fakeContext();
    const player = createChimePlayer(() => fake.ctx as never);
    expect(await player.unlock()).toBe(true);
    expect(player.play()).toBe(true);
    expect(fake.started).toHaveLength(CHIME_NOTES.length);
    expect(Math.max(...fake.peaks)).toBeLessThanOrEqual(CHIME_PEAK_GAIN);
  });

  it("handles autoplay refusal and missing Web Audio without throwing", async () => {
    const refused = createChimePlayer(() => fakeContext("suspended", { resumeFails: true }).ctx as never);
    expect(await refused.unlock()).toBe(false);
    expect(refused.play()).toBe(false);
    const unsupported = createChimePlayer(() => null);
    expect(await unsupported.unlock()).toBe(false);
    expect(unsupported.play()).toBe(false);
  });

  it("releases the audio context on dispose", async () => {
    const fake = fakeContext();
    const player = createChimePlayer(() => fake.ctx as never);
    await player.unlock();
    player.dispose();
    expect(fake.ctx.close).toHaveBeenCalledTimes(1);
    expect(player.isReady()).toBe(false);
    expect(player.play()).toBe(false);
  });

  it("the test sound plays from the click and then closes its context", async () => {
    vi.useFakeTimers();
    const fake = fakeContext();
    expect(await playTestChime(() => fake.ctx as never)).toBe(true);
    expect(fake.started).toHaveLength(CHIME_NOTES.length);
    vi.runAllTimers();
    expect(fake.ctx.close).toHaveBeenCalledTimes(1);
  });
});
