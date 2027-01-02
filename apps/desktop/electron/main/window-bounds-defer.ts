import type { BrowserWindow } from "electron";

type BoundsRefitScheduler = {
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
};

const scheduler: BoundsRefitScheduler = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) => clearTimeout(timer),
};

/**
 * A drag-to-restore fires `unmaximize` while the native move stream is still
 * active. Re-planning bounds mid-drag fights the window server and lands as a
 * jump on pointer release (ADR 0132, issue #18), so the work-area refit that
 * issue #544 needs on unmaximize is deferred until the stream goes quiet.
 *
 * Every `move` re-arms the settle window, so the refit only lands after the
 * user stops dragging and the window has settled at the drop position. A
 * non-drag unmaximize (restore button, keyboard shortcut) emits no move stream,
 * so the refit still lands after a single settle window and the #544
 * off-screen clamp is preserved.
 */
export function installDeferredBoundsRefit(
  window: Pick<BrowserWindow, "on" | "removeListener">,
  refit: () => void,
  settleMs: number,
  timers: BoundsRefitScheduler = scheduler,
): void {
  let pending = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (settleTimer) {
      timers.clearTimeout(settleTimer);
      settleTimer = null;
    }
  };
  const flush = () => {
    settleTimer = null;
    if (!pending) return;
    pending = false;
    refit();
  };
  const schedule = () => {
    pending = true;
    clear();
    settleTimer = timers.setTimeout(flush, settleMs);
  };
  const onMove = () => {
    // Keep pushing the refit back while the drag is still moving the window.
    if (pending) schedule();
  };
  const dispose = () => {
    pending = false;
    clear();
    window.removeListener("unmaximize", schedule);
    window.removeListener("move", onMove);
    window.removeListener("closed", dispose);
  };
  window.on("unmaximize", schedule);
  window.on("move", onMove);
  window.on("closed", dispose);
}
