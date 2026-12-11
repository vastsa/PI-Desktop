type Host = { call<T>(method: string, params?: Record<string, unknown>): Promise<T> };
export type ScheduledLaunch = { sessionId: string; prompt: string; runId: string };

/** How often the tick re-checks active goals that carry no deadline. */
const GOAL_WATCH_INTERVAL_MS = 60_000;

/** Runs through the same prompt entry point as an interactive desktop turn. */
export async function executeScheduledTask(options: {
  host: Host;
  isCurrent: () => boolean;
  id: string;
  automatic: boolean;
  runs: Map<string, string>;
  prompt: (sessionId: string, content: string) => Promise<unknown>;
}): Promise<ScheduledLaunch> {
  const { host, id, automatic, runs, prompt, isCurrent } = options;
  const launch = await host.call<ScheduledLaunch>("scheduled.run", { id, automatic });
  try {
    if (!isCurrent()) throw new Error("scheduled runtime stopped");
    runs.set(launch.sessionId, launch.runId);
    await prompt(launch.sessionId, launch.prompt);
    return launch;
  } catch (error) {
    if (runs.get(launch.sessionId) === launch.runId) runs.delete(launch.sessionId);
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
  /**
   * Goal watchdog: an active goal no timer owns is re-armed from this tick at
   * most once per `watchGoalsIntervalMs`, so a stopped chat cannot leave its
   * goal active and silent forever. The sweep itself stays the only writer.
   */
  watchGoals?: () => Promise<unknown>;
  watchGoalsIntervalMs?: number;
  report: (error: unknown) => void;
}) {
  let stopped = false;
  let polling = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const dispatches = new Map<string, { host: Host }>();
  let lastGoalWatchAt = 0;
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
      // The watchdog shares this tick. A goal the Host left without a deadline
      // is armed here again, so the tick above resumes it on its next pass;
      // without it a restart, a windowless checkpoint or a dispatch that could
      // not start leaves the goal active and silent until the user types.
      if (options.watchGoals && !stopped && options.getHost() === host) {
        const now = Date.now();
        if (now - lastGoalWatchAt >= (options.watchGoalsIntervalMs ?? GOAL_WATCH_INTERVAL_MS)) {
          lastGoalWatchAt = now;
          try {
            await options.watchGoals();
          } catch (error) {
            options.report(error);
          }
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
