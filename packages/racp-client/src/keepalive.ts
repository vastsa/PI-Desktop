/** Quiet time before the client asks whether the Host is still there. */
export const KEEPALIVE_IDLE_MS = 10_000;
/** Generous on purpose: a busy Host or one large frame on a slow link is not a dead connection. */
export const KEEPALIVE_TIMEOUT_MS = 20_000;
/** After waking up, a socket that died meanwhile should not hold the user that long. */
export const KEEPALIVE_WAKE_TIMEOUT_MS = 8_000;
/** A timer this late means the device slept or the page was frozen, not that the Host was silent. */
const PAUSED_MS = 5_000;

export type Keepalive = {
  /** Any frame arrived; it proves the connection as well as an answer does. */
  received(): void;
  /** Ask now, with a shorter deadline. */
  check(): void;
  stop(): void;
};

/**
 * Notices a connection that died without a close event, as after a network
 * switch or sleep. Browsers expose no ping frames, so the question is an
 * ordinary request, and only a connection that has gone quiet is asked.
 */
export function createKeepalive(options: { ping: () => void; onDead: () => void }): Keepalive {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastReceived = Date.now();
  let deadline: number | null = null;
  let excused = false;

  const schedule = (ms: number, run: () => void) => {
    clearTimeout(timer);
    timer = setTimeout(run, ms);
    // Node only: watching a connection must not keep the process alive.
    (timer as { unref?: () => void }).unref?.();
  };
  const idle = () => {
    const rest = lastReceived + KEEPALIVE_IDLE_MS - Date.now();
    if (rest <= 0) ask(KEEPALIVE_TIMEOUT_MS);
    // A clock set back must not postpone the next question.
    else schedule(Math.min(rest, KEEPALIVE_IDLE_MS), idle);
  };
  const ask = (timeoutMs: number) => {
    deadline = Date.now() + timeoutMs;
    schedule(timeoutMs, () => {
      // The answer may be waiting behind this timer: ask once more before giving up.
      if (!excused && Date.now() - deadline! > PAUSED_MS) {
        excused = true;
        return ask(KEEPALIVE_WAKE_TIMEOUT_MS);
      }
      options.onDead();
    });
    options.ping();
  };

  schedule(KEEPALIVE_IDLE_MS, idle);
  return {
    received() {
      lastReceived = Date.now();
      excused = false;
      if (deadline === null) return;
      deadline = null;
      schedule(KEEPALIVE_IDLE_MS, idle);
    },
    check() {
      const left = deadline === null ? 0 : deadline - Date.now();
      // Repeated wake-ups must not keep postponing a running check.
      if (left > 0 && left <= KEEPALIVE_WAKE_TIMEOUT_MS) return;
      ask(KEEPALIVE_WAKE_TIMEOUT_MS);
    },
    stop: () => clearTimeout(timer),
  };
}
