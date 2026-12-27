import { providerRateLimitDelayMs, providerSetupRetryDelayMs, serverRetryDelayMs } from "./provider-retry.js";

export type NetworkHint = "online" | "resume";
type Wake = (reason: NetworkHint, offsetMs: number) => void;
// Only pending network backoffs subscribe. A hint never touches a live fetch.
const waiting = new Set<Wake>();

export function networkRestored(reason: NetworkHint): void {
  const batch = [...waiting];
  batch.forEach((wake, index) => wake(reason, Math.floor((index + Math.random()) * 5_000 / batch.length)));
}

export function retryTiming(input: {
  infinite: boolean;
  rateLimited: boolean;
  attempt: number;
  elapsedMs: number;
  headers?: Readonly<Record<string, string>>;
  now: number;
}) {
  const { infinite, rateLimited, attempt, elapsedMs, headers, now } = input;
  const localMs = !infinite && rateLimited ? providerRateLimitDelayMs(attempt)
    : infinite && elapsedMs >= 900_000 ? 60_000
    : infinite && elapsedMs >= 300_000 ? 30_000
    : infinite && elapsedMs >= 60_000 ? 15_000
    : providerSetupRetryDelayMs(attempt);
  const serverMs = serverRetryDelayMs(headers, Number.MAX_SAFE_INTEGER, now) ?? 0;
  return { localMs, serverMs, delayMs: Math.max(localMs, serverMs) };
}

/** One timer per waiter. Replace it on an earlier hint; never race two dispatches. */
export function waitForRetry(input: {
  delayMs: number;
  serverMs: number;
  wakeOnNetwork: boolean;
  signal?: AbortSignal;
  onWake: (reason: NetworkHint, delayMs: number) => void;
}): Promise<void> {
  const { signal } = input;
  return new Promise((resolve, reject) => {
    const start = Date.now();
    let due = start + input.delayMs;
    let timer: ReturnType<typeof setTimeout>;
    function cleanup() {
      clearTimeout(timer);
      waiting.delete(wake);
      signal?.removeEventListener("abort", abort);
    }
    function abort() {
      cleanup();
      reject(new DOMException("Request aborted", "AbortError"));
    }
    function arm() {
      const remaining = due - Date.now();
      if (remaining <= 0) {
        cleanup();
        resolve();
        return;
      }
      // Node otherwise converts delays above INT32_MAX to one millisecond.
      timer = setTimeout(arm, Math.min(remaining, 2_147_483_647));
    }
    function wake(reason: NetworkHint, offsetMs: number) {
      const now = Date.now();
      const next = Math.max(start + input.serverMs, now + offsetMs);
      // A platform timer can pause in sleep while the wall clock passes its
      // deadline. Re-arm that pending timer too, spaced across the wake batch.
      if ((due > now && next >= due) || !waiting.delete(wake)) return;
      clearTimeout(timer);
      due = next;
      arm();
      input.onWake(reason, next - now);
    }
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (input.wakeOnNetwork) waiting.add(wake);
    arm();
  });
}
