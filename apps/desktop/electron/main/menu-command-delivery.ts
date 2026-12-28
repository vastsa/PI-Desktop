/**
 * Abort-aware waiting for one delivery of a native application menu command.
 *
 * A plugin `ui/newTask` call is bounded by its caller while the main window
 * may still be created or loading its renderer. These helpers let the real
 * lifecycle stop waiting on cancellation without leaking timers or listeners,
 * and keep the late gate wake-up from resuming a delivery the caller already
 * abandoned.
 */

export type AbortableSettlement<T> =
  | { status: "fulfilled"; value: T }
  | { status: "rejected"; error: unknown }
  | { status: "aborted" };

/** Settle `promise` unless `signal` aborts first; a late rejection is observed. */
export function settleWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<AbortableSettlement<T>> {
  if (!signal) {
    return promise.then(
      (value) => ({ status: "fulfilled", value }),
      (error) => ({ status: "rejected", error }),
    );
  }
  if (signal.aborted) {
    // The abandoned promise may still reject; keep that from surfacing as an
    // unhandled rejection now that no caller awaits it.
    promise.catch(() => undefined);
    return Promise.resolve({ status: "aborted" });
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (result: AbortableSettlement<T>) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => finish({ status: "aborted" });
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(signal.aborted ? { status: "aborted" } : { status: "fulfilled", value }),
      (error) => finish(signal.aborted ? { status: "aborted" } : { status: "rejected", error }),
    );
  });
}
