/**
 * KareOps Connect: a short, quiet two-note chime made with the Web Audio
 * API. No audio file, no network, no dependency.
 *
 * Browsers only let a page start audio after a user gesture in that tab.
 * `createChimePlayer` therefore creates nothing up front: `unlock()` is
 * called from a gesture (any click or key press in the dashboard, or the
 * "Play test sound" button) and creates/resumes the AudioContext. Until
 * then `play()` does nothing and reports false, so another tab that can
 * play takes the sound instead. Once running, the context keeps playing
 * while the tab is in the background.
 */

type AudioContextLike = Pick<AudioContext, "state" | "currentTime" | "destination" | "resume" | "close" | "createOscillator" | "createGain">;
export type AudioContextFactory = () => AudioContextLike | null;

/** Notes (Hz), start offsets (s) and the peak level: soft and brief. */
export const CHIME_NOTES: ReadonlyArray<{ freq: number; at: number }> = [
  { freq: 880, at: 0 },
  { freq: 1318.51, at: 0.09 },
];
export const CHIME_PEAK_GAIN = 0.07;
export const CHIME_DECAY_S = 0.45;

export const defaultAudioContextFactory: AudioContextFactory = () => {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor();
  } catch {
    return null;
  }
};

export interface ChimePlayer {
  /** Call from a user gesture. Resolves true when sound can play. */
  unlock(): Promise<boolean>;
  /** True once the context is running. */
  isReady(): boolean;
  /** Plays the chime if ready; returns whether it was scheduled. */
  play(): boolean;
  /** Closes the context. The player can be unlocked again afterwards. */
  dispose(): void;
}

export function createChimePlayer(factory: AudioContextFactory = defaultAudioContextFactory): ChimePlayer {
  let ctx: AudioContextLike | null = null;

  const isReady = () => ctx?.state === "running";

  return {
    async unlock() {
      if (!ctx) ctx = factory();
      if (!ctx) return false;
      if (ctx.state !== "running") {
        try {
          await ctx.resume();
        } catch {
          return false;
        }
      }
      return isReady();
    },
    isReady,
    play() {
      if (!ctx || !isReady()) return false;
      try {
        const start = ctx.currentTime + 0.01;
        for (const note of CHIME_NOTES) {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "sine";
          osc.frequency.setValueAtTime(note.freq, start + note.at);
          gain.gain.setValueAtTime(0.0001, start + note.at);
          gain.gain.exponentialRampToValueAtTime(CHIME_PEAK_GAIN, start + note.at + 0.012);
          gain.gain.exponentialRampToValueAtTime(0.0001, start + note.at + CHIME_DECAY_S);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(start + note.at);
          osc.stop(start + note.at + CHIME_DECAY_S + 0.02);
          // Free the nodes as soon as the note ends.
          osc.onended = () => {
            osc.disconnect();
            gain.disconnect();
          };
        }
        return true;
      } catch {
        return false;
      }
    },
    dispose() {
      const current = ctx;
      ctx = null;
      if (current) void current.close().catch(() => {});
    },
  };
}

/** "Play test sound": a one-off player, opened from the click and closed after the chime. */
export async function playTestChime(factory: AudioContextFactory = defaultAudioContextFactory): Promise<boolean> {
  const player = createChimePlayer(factory);
  const ready = await player.unlock();
  const played = ready && player.play();
  setTimeout(() => player.dispose(), (CHIME_DECAY_S + 0.5) * 1000);
  return played;
}
