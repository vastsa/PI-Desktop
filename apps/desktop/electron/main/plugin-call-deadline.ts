import { DEFAULT_RPC_TIMEOUT_MS } from "@pi-desktop/shared";

// Two independent guard phases plus one non-cancellable settings RPC. The
// child cannot choose the duration, reset the budget or pause another plugin.
const MAX_TRIAL_WAIT_MS = 2 * 15_000 + DEFAULT_RPC_TIMEOUT_MS + 1_000;

export type PendingCall = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  deadline: ReturnType<typeof callDeadline>;
};

export function callDeadline(panel: boolean, timeoutMs: number, expire: () => void) {
  const due = Date.now() + timeoutMs;
  let timer = setTimeout(expire, timeoutMs);
  let closed = false;
  let available = panel;
  return {
    close() {
      closed = true;
      clearTimeout(timer);
    },
    async waitForTrial(result: Promise<unknown>) {
      if (!available || closed) return result;
      available = false;
      const remaining = Math.max(0, Math.min(timeoutMs, due - Date.now()));
      clearTimeout(timer);
      timer = setTimeout(expire, MAX_TRIAL_WAIT_MS);
      try { return await result; }
      finally {
        if (!closed) {
          clearTimeout(timer);
          timer = setTimeout(expire, remaining);
        }
      }
    },
  };
}
