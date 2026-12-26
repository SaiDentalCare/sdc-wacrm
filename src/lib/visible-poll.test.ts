import { afterEach, expect, it, vi } from "vitest";
import { startVisiblePoll } from "./visible-poll";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("pauses hidden and offline polling, resumes once, prevents overlap and cleans up", async () => {
  vi.useFakeTimers();
  const document = Object.assign(new EventTarget(), { hidden: true });
  const window = new EventTarget();
  const navigator = { onLine: true };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", window);
  vi.stubGlobal("navigator", navigator);
  let complete: () => void = () => {};
  const read = vi.fn(() => new Promise<void>(resolve => { complete = resolve; }));
  const stop = startVisiblePoll(read, 5_000);

  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).not.toHaveBeenCalled();
  document.hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(read).toHaveBeenCalledTimes(1);

  navigator.onLine = false;
  window.dispatchEvent(new Event("offline"));
  complete();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(1);
  navigator.onLine = true;
  window.dispatchEvent(new Event("online"));
  expect(read).toHaveBeenCalledTimes(2);

  stop();
  complete();
  window.dispatchEvent(new Event("online"));
  await vi.runAllTimersAsync();
  expect(read).toHaveBeenCalledTimes(2);
});
