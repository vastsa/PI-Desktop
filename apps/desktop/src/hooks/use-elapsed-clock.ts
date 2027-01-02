import { useEffect, useState } from "react";

// Only visual elapsed labels share this clock. Task execution, retries and
// deadlines must not depend on the document being visible.
const listeners = new Set<(now: number) => void>();
let timer: number | undefined;

function tick() {
  const now = Date.now();
  for (const update of listeners) update(now);
}

function syncTimer() {
  if (!listeners.size || document.hidden) {
    if (timer !== undefined) window.clearInterval(timer);
    timer = undefined;
  } else if (timer === undefined) {
    tick(); // Catch up from wall time after restoring the window.
    timer = window.setInterval(tick, 1000);
  }
}

/** Visible but unfocused windows still show the correct elapsed time. */
export function useElapsedClock(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    listeners.add(setNow);
    if (listeners.size === 1) {
      document.addEventListener("visibilitychange", syncTimer);
      syncTimer();
    } else {
      setNow(Date.now());
    }
    return () => {
      listeners.delete(setNow);
      if (!listeners.size) {
        document.removeEventListener("visibilitychange", syncTimer);
        syncTimer();
      }
    };
  }, [active]);
  return now;
}
