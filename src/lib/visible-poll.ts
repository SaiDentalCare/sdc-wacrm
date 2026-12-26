export function browserCanPoll() {
  return !document.hidden && navigator.onLine;
}

/** Schedule the next read after the previous one completes. Resume once on return. */
export function startVisiblePoll(read: () => Promise<void>, intervalMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let stopped = false;
  const schedule = () => {
    clearTimeout(timer);
    if (!stopped && !running && browserCanPoll()) timer = setTimeout(run, intervalMs);
  };
  async function run() {
    clearTimeout(timer);
    if (stopped || running || !browserCanPoll()) return;
    running = true;
    try { await read(); }
    finally {
      running = false;
      schedule();
    }
  }
  const onAvailability = () => {
    if (browserCanPoll()) void run();
    else clearTimeout(timer);
  };
  document.addEventListener("visibilitychange", onAvailability);
  window.addEventListener("online", onAvailability);
  window.addEventListener("offline", onAvailability);
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onAvailability);
    window.removeEventListener("online", onAvailability);
    window.removeEventListener("offline", onAvailability);
  };
}
