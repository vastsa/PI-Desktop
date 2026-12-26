type Host = { call<T>(method: string, params?: Record<string, unknown>): Promise<T> };
export type ScheduledLaunch = { sessionId: string; prompt: string; runId: string; task?: { permissionMode?: string } };

/**
 * Scheduled runs keyed by session, then by turn. A session may host several
 * scheduled runs (two tasks targeting the same chat), so a single run per
 * session would let the second dispatch overwrite the first and strand it as
 * `running` forever. NUL-prefixed `pending:<runId>` keys hold runner claims,
 * `legacy:<runId>` keys hold claims from the `scheduled.run` IPC whose prompt
 * the renderer sends itself; both are bound to a durable turn at admission,
 * so turn finalization can always use an exact turn lookup.
 */
export type ScheduledRunsBySession = Map<string, Map<string, string>>;

const PENDING_TURN_PREFIX = "\0pending:";
const LEGACY_TURN_PREFIX = "\0legacy:";

function isPendingTurnKey(key: string): boolean {
  return key.startsWith(PENDING_TURN_PREFIX) || key.startsWith(LEGACY_TURN_PREFIX);
}

function setClaim(runs: ScheduledRunsBySession, sessionId: string, key: string, runId: string): void {
  let byTurn = runs.get(sessionId);
  if (!byTurn) {
    byTurn = new Map();
    runs.set(sessionId, byTurn);
  }
  byTurn.set(key, runId);
}

/**
 * Claim a run before its prompt is sent. The agent IPC uses the session entry
 * to exclude scheduled prompts from user-message plugin observation and cache
 * warming, and admission can bind the claim to the durable turn before any
 * turn finalization can observe it.
 */
export function claimScheduledRun(
  runs: ScheduledRunsBySession,
  sessionId: string,
  runId: string,
): void {
  setClaim(runs, sessionId, `${PENDING_TURN_PREFIX}${runId}`, runId);
}

/** Claim a run whose prompt the renderer sends after `scheduled.run`. */
export function claimLegacyScheduledRun(
  runs: ScheduledRunsBySession,
  sessionId: string,
  runId: string,
): void {
  setClaim(runs, sessionId, `${LEGACY_TURN_PREFIX}${runId}`, runId);
}

/**
 * The one legacy claim a renderer prompt can own. Never guess which of
 * several outstanding claims started from an unrelated turn or report ACK.
 */
export function soleLegacyRunIdForSession(
  runs: ScheduledRunsBySession,
  sessionId: string,
): string | undefined {
  let found: string | undefined;
  for (const [key, runId] of runs.get(sessionId) ?? []) {
    if (!key.startsWith(LEGACY_TURN_PREFIX)) continue;
    if (found !== undefined) return undefined;
    found = runId;
  }
  return found;
}

/** Move a claim onto the turn it created; a no-op if it already settled. */
export function bindScheduledRun(
  runs: ScheduledRunsBySession,
  sessionId: string,
  runId: string,
  turnId: string | undefined,
): void {
  const byTurn = runs.get(sessionId);
  if (!byTurn) return;
  let claimKey: string | undefined;
  for (const [key, value] of byTurn) {
    if (isPendingTurnKey(key) && value === runId) {
      claimKey = key;
      break;
    }
  }
  // finishTurn already released the claim: the run settled and re-adding it
  // would leave a stale entry that would never be finalized again.
  if (!claimKey || !turnId) return;
  byTurn.delete(claimKey);
  byTurn.set(turnId, runId);
}

/** Admission binds every claim before finalization, so this lookup is exact. */
export function peekScheduledRun(
  runs: ScheduledRunsBySession,
  sessionId: string,
  turnId: string,
): string | undefined {
  return runs.get(sessionId)?.get(turnId);
}

export function releaseScheduledRun(
  runs: ScheduledRunsBySession,
  sessionId: string,
  turnId: string,
  runId: string,
): void {
  const byTurn = runs.get(sessionId);
  if (!byTurn) return;
  for (const [key, value] of byTurn) {
    if (value === runId && (key === turnId || turnId === "" || isPendingTurnKey(key))) {
      byTurn.delete(key);
      break;
    }
  }
  if (byTurn.size === 0) runs.delete(sessionId);
}

/** An ACK can drain an admitted run, never a prompt still awaiting admission. */
export function boundScheduledRuns(runs: ScheduledRunsBySession, sessionId: string): [string, string][] {
  return [...(runs.get(sessionId) ?? [])].filter(([turnId]) => !isPendingTurnKey(turnId));
}

export function scheduledRunIdsForSession(
  runs: ScheduledRunsBySession,
  sessionId: string,
): string[] {
  return [...(runs.get(sessionId)?.values() ?? [])];
}

function promptTurnId(result: unknown): string | undefined {
  const turnId = (result as { turnId?: unknown } | null)?.turnId;
  return typeof turnId === "string" && turnId.trim() ? turnId : undefined;
}

function isBusyError(error: unknown): boolean {
  const candidate = error as { errorCode?: unknown; data?: { errorCode?: unknown } } | null;
  return candidate?.errorCode === "AGENT_BUSY" || candidate?.data?.errorCode === "AGENT_BUSY";
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs through the same prompt entry point as an interactive desktop turn. */
export async function executeScheduledTask(options: {
  host: Host;
  isCurrent: () => boolean;
  id: string;
  automatic: boolean;
  runs: ScheduledRunsBySession;
  prompt: (sessionId: string, content: string, permissionMode: string | undefined, runId: string) => Promise<unknown>;
  /** Delay between AGENT_BUSY retries; injectable for tests. */
  busyDelayMs?: number;
  maxBusyAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ScheduledLaunch> {
  const { host, id, automatic, runs, prompt, isCurrent } = options;
  const sleep = options.sleep ?? defaultSleep;
  const busyDelayMs = options.busyDelayMs ?? 2_000;
  const maxBusyAttempts = Math.max(1, options.maxBusyAttempts ?? 30);
  const launch = await host.call<ScheduledLaunch>("scheduled.run", { id, automatic });
  try {
    if (!isCurrent()) throw new Error("scheduled runtime stopped");
    let attempts = 0;
    for (;;) {
      // Claim before the prompt is admitted. agentPrompt binds the claim to
      // the durable turn it opens; the bind below is the fallback for a reply
      // that did not go through that admission path.
      claimScheduledRun(runs, launch.sessionId, launch.runId);
      try {
        const result = await prompt(launch.sessionId, launch.prompt, launch.task?.permissionMode, launch.runId);
        bindScheduledRun(runs, launch.sessionId, launch.runId, promptTurnId(result));
        return launch;
      } catch (error) {
        // Never leave a claim for a prompt that was refused, and do not keep
        // one during a busy-target wait: an unrelated turn ending in that
        // window must not settle this run.
        releaseScheduledRun(runs, launch.sessionId, "", launch.runId);
        // A target session with an active turn is busy, not broken: wait for
        // it instead of recording a failed run for every collision.
        attempts += 1;
        if (!isBusyError(error) || attempts >= maxBusyAttempts || !isCurrent()) throw error;
        await sleep(busyDelayMs);
      }
    }
  } catch (error) {
    releaseScheduledRun(runs, launch.sessionId, "", launch.runId);
    try {
      await host.call("scheduled.finishRun", {
        runId: launch.runId,
        status: "error",
        errorCode: "SCHEDULE_DISPATCH_FAILED",
      });
    } catch (persistenceError) {
      throw new AggregateError([error, persistenceError], "Scheduled dispatch and failure recording both failed");
    }
    throw error;
  }
}

export function createScheduledRunner(options: {
  getHost: () => Host | null;
  execute: (id: string) => Promise<unknown>;
  /**
   * Due autonomous goals (issue #1995). The same tick owns both, so no second
   * timer exists; a goal failure is reported and never stops the tasks.
   */
  resumeGoals?: () => Promise<unknown>;
  report: (error: unknown) => void;
}) {
  let stopped = false;
  let polling = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const dispatches = new Map<string, { host: Host }>();
  const tick = async () => {
    if (stopped || polling) return;
    const host = options.getHost();
    if (!host) return;
    polling = true;
    try {
      try {
        const { ids } = await host.call<{ ids: string[] }>("scheduled.due");
        for (const id of ids) {
          if (stopped || options.getHost() !== host) break;
          if (dispatches.get(id)?.host === host) continue;
          const owner = { host };
          dispatches.set(id, owner);
          // Polling owns admission requests, not the duration of prompt setup.
          // Host remains authoritative for enabled/due/overlap checks. Keep a
          // local owner until setup settles so another poll cannot dispatch the
          // same task while its admission request is still in flight.
          void (async () => {
            try {
              await options.execute(id);
            } catch (error) {
              options.report(error);
            } finally {
              if (dispatches.get(id) === owner) dispatches.delete(id);
            }
          })();
        }
      } catch (error) {
        options.report(error);
      }
      // Due goals are polled from the same tick: one timer, one place that
      // decides what the Host asked to run (issue #1995).
      if (options.resumeGoals && !stopped && options.getHost() === host) {
        try {
          await options.resumeGoals();
        } catch (error) {
          options.report(error);
        }
      }
    } finally {
      polling = false;
    }
  };
  return {
    tick,
    start() {
      if (timer || stopped) return;
      timer = setInterval(() => void tick(), 30_000);
      timer.unref();
      void tick();
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
