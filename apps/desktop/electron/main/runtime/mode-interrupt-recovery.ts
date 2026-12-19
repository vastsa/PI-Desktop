import type { ModeControlResult, ModeRun, ModeRunResult, ModeSettleResult } from "@pi-desktop/shared";

type Host = { call<T>(method: string, params: Record<string, unknown>): Promise<T> };
export type TurnClaim = {
  sessionId: string;
  runId: string;
  retrySettlement?: () => Promise<ModeSettleResult>;
};

type Dependencies = {
  getHost: () => Host | null;
  isQuitting: () => boolean;
  abortTurn: (sessionId: string, turnId: string) => Promise<boolean | void>;
  interruptedTurnIdle: (sessionId: string, turnId: string) => Promise<boolean>;
  waitForTurnSettlement: (sessionId: string, turnId: string, signal?: AbortSignal) => Promise<void>;
  logger: { app: (area: string, level: string, message: string, detail: object) => void };
};

const retryDelays = [1000, 3000, 5000];

/** A failed abort can release Main's busy flag before the runtime exits.
 * Keep the queue intact; after Stop only observe, never abort or resume again. */
export function createInterruptDrain(deps: Dependencies & { wakeQueue?: (id: string) => void }) {
  const draining = new Map<string, string>();
  function watch(sessionId: string, turnId: string) {
    draining.set(sessionId, turnId);
    const check = async () => {
      if (draining.get(sessionId) !== turnId) return;
      if (deps.isQuitting()) {
        draining.delete(sessionId);
        return;
      }
      let idle = false;
      try {
        idle = await deps.interruptedTurnIdle(sessionId, turnId);
      } catch {
        deps.logger.app("session", "warn", "interrupted runtime status unavailable", { sessionId, turnId });
      }
      if (draining.get(sessionId) !== turnId) return;
      if (!idle && !deps.isQuitting()) {
        setTimeout(() => void check(), 1000).unref();
        return;
      }
      draining.delete(sessionId);
      if (!deps.isQuitting()) deps.wakeQueue?.(sessionId);
    };
    void check();
  }
  return { watch, pending: (sessionId: string) => draining.has(sessionId) };
}

/** The Host already changed ownership. Never replay that change or redirect an abort to the current turn. */
export async function completeModeInterrupt(
  deps: Dependencies, host: Host, result: ModeControlResult, owner: ModeRun, turnId: string, claim?: TurnClaim,
): Promise<ModeSettleResult> {
  const { sessionId, id: runId, revision } = owner;
  const expired = new AbortController();
  const current = () => !deps.isQuitting() && deps.getHost() === host;
  const read = async () => (await host.call<ModeRunResult>("modes.get", { sessionId })).run;
  const matches = (run: ModeRun | null) => run?.id === runId && run.revision === revision
    && run.state === owner.state && !run.workflowDecision && run.activeTurnId === owner.activeTurnId;
  const warn = (message: string) => deps.logger.app("session", "warn", message, { sessionId, runId, turnId });
  const stale = (run: ModeRun | null): ModeSettleResult => ({ run, continue: false });
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>(resolve => {
    deadline = setTimeout(() => { expired.abort(); resolve(null); }, 30_000);
  });
  async function reconcile(): Promise<ModeSettleResult | null> {
    let idle = false;
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      if (attempt) await new Promise<void>(resolve => { retryTimer = setTimeout(resolve, retryDelays[attempt - 1]); });
      if (!current() || expired.signal.aborted) return stale(null);
      try {
        if (attempt) {
          const latest = await read();
          if (!current() || expired.signal.aborted || !matches(latest)) return stale(latest);
        }
        if (!idle) {
          let accepted = false;
          try {
            accepted = await deps.abortTurn(sessionId, turnId) !== false;
          } catch {
            warn("mode interrupt acknowledgement unavailable");
          }
          if (!current() || expired.signal.aborted) return stale(null);
          // A failed RPC can still have run the Main finalizer. Inspect the sidecar separately.
          if (!accepted && !await deps.interruptedTurnIdle(sessionId, turnId)) continue;
          if (!current() || expired.signal.aborted) return stale(null);
          await deps.waitForTurnSettlement(sessionId, turnId, expired.signal);
          idle = true;
        }
        if (!current() || expired.signal.aborted) return stale(null);
        // Main releases waiters even when Host accounting failed. Replay the same idempotent
        // payload (including usage), never a fabricated zero-token completion or a new claim.
        if (claim?.retrySettlement) {
          const settled = await claim.retrySettlement();
          if (settled.run?.activeTurnId === turnId) continue;
          claim.retrySettlement = undefined;
        }
        if (!current() || expired.signal.aborted) return stale(null);
        const latest = await read();
        if (!current() || expired.signal.aborted) return stale(null);
        if (!matches(latest)) return stale(latest);
        if (latest?.activeTurnId === turnId) continue;
        return { ...result, run: latest };
      } catch {
        warn("mode interrupt settlement not confirmed");
      }
    }
    return null;
  }
  let outcome: ModeSettleResult | null;
  try {
    outcome = await Promise.race([reconcile(), timeout]);
  } finally {
    clearTimeout(deadline);
    clearTimeout(retryTimer);
  }
  if (outcome) return outcome;
  if (!current()) return stale(null);
  warn("mode interrupt exhausted; stopping the original workflow");
  try {
    return await host.call<ModeSettleResult>("modes.control", { sessionId, runId, expectedRevision: revision, action: "stop" });
  } catch (error) {
    // An intervening approval, replacement or settled turn owns the newer revision.
    const latest = await read();
    if (matches(latest)) throw error;
    return stale(latest);
  }
}
