type Host = { call<T>(method: string, params?: Record<string, unknown>): Promise<T> };
export type ScheduledLaunch = { sessionId: string; prompt: string; runId: string; task?: { permissionMode?: string } };

/**
 * Scheduled runs keyed by session, then by turn. A session may host several
 * scheduled runs (two tasks targeting the same chat), so a single run per
 * session would let the second dispatch overwrite the first and strand it as
 * `running` forever. The empty-string key holds a run whose prompt result did
 * not report a turn id yet.
 */
export type ScheduledRunsBySession = Map<string, Map<string, string>>;

export function recordScheduledRun(
  runs: ScheduledRunsBySession,
  sessionId: string,
  turnId: string | undefined,
  runId: string,
): void {
  let byTurn = runs.get(sessionId);
  if (!byTurn) {
    byTurn = new Map();
    runs.set(sessionId, byTurn);
  }
  byTurn.set(turnId ?? "", runId);
}

export function peekScheduledRun(
  runs: ScheduledRunsBySession,
  sessionId: string,
  turnId: string,
): string | undefined {
  const byTurn = runs.get(sessionId);
  return byTurn?.get(turnId) ?? byTurn?.get("");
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
    if (value === runId && (key === turnId || key === "" || turnId === "")) {
      byTurn.delete(key);
      break;
    }
  }
  if (byTurn.size === 0) runs.delete(sessionId);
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
  prompt: (sessionId: string, content: string, permissionMode: string | undefined) => Promise<unknown>;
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
      try {
        const result = await prompt(launch.sessionId, launch.prompt, launch.task?.permissionMode);
        // Record only after the prompt accepted, keyed by the turn it
        // created, so concurrent runs on one session never overwrite each
        // other and a failed dispatch leaves no stale entry behind.
        recordScheduledRun(runs, launch.sessionId, promptTurnId(result), launch.runId);
        return launch;
      } catch (error) {
        // A target session with an active turn is busy, not broken: wait for
        // it instead of recording a failed run for every collision.
        attempts += 1;
        if (!isBusyError(error) || attempts >= maxBusyAttempts || !isCurrent()) throw error;
        await sleep(busyDelayMs);
      }
    }
  } catch (error) {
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
