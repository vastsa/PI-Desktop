/**
 * The session's durable goal is kept in step with the Goal run that carries it
 * (issue #1995).
 *
 * The user has one way to start a Goal: send a prompt in Goal mode. That path
 * already starts the staged run (`modes.startGoal`); this module only records
 * the same objective as the session's persisted goal afterwards, so the
 * composer's goal bar has something to show and a resumption has a deadline
 * owner. Nothing here may block or fail the turn the user just sent.
 */
import { isSessionGoalClosed, type GoalResult, type ModeRunResult, type SessionGoal } from "@pi-desktop/shared";

type Host = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

export type GoalLandingDeps = {
  getHost: () => Host | null;
  logger: { app: (...args: any[]) => void };
};

export type GoalLandingInput = {
  sessionId: string;
  /** The run's input: what the user asked the goal to achieve. */
  objective: string;
  maxTurns: number | null;
  maxTokens: number | null;
};

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const data = (error as { data?: unknown }).data;
  const nested = typeof data === "object" && data !== null
    ? (data as { errorCode?: unknown }).errorCode
    : undefined;
  if (typeof nested === "string") return nested;
  const own = (error as { errorCode?: unknown }).errorCode;
  return typeof own === "string" ? own : undefined;
}

/**
 * Write `objective` onto the goal, retrying once against a revision that moved
 * under us. A goal that changed again is left alone: the objective is the
 * user's next message, not a correction worth fighting for.
 */
async function updateObjective(host: Host, goal: SessionGoal, objective: string): Promise<SessionGoal> {
  const request = {
    sessionId: goal.sessionId,
    expectedRevision: goal.revision,
    objective,
  };
  try {
    const { goal: updated } = await host.call<GoalResult>("goals.update", request);
    return updated ?? goal;
  } catch (error) {
    if (errorCode(error) !== "GOAL_REVISION_CONFLICT") throw error;
    const { goal: latest } = await host.call<GoalResult>("goals.get", { sessionId: goal.sessionId });
    if (!latest || isSessionGoalClosed(latest.status) || latest.objective === objective) return latest ?? goal;
    const { goal: retried } = await host.call<GoalResult>("goals.update", {
      sessionId: latest.sessionId,
      expectedRevision: latest.revision,
      objective,
    });
    return retried ?? latest;
  }
}

/**
 * Record the started run's objective as the session's goal: start one when the
 * session has none (or its goal is final), edit an open goal that says
 * something else, and lift a paused goal back to `active`.
 */
export async function landGoalAfterStart(
  deps: GoalLandingDeps,
  input: GoalLandingInput,
): Promise<SessionGoal | null> {
  const host = deps.getHost();
  if (!host) return null;
  try {
    const { goal } = await host.call<GoalResult>("goals.get", { sessionId: input.sessionId });
    if (!goal || isSessionGoalClosed(goal.status)) {
      const started = await host.call<GoalResult>("goals.start", {
        sessionId: input.sessionId,
        objective: input.objective,
        budget: { maxTurns: input.maxTurns, maxTokens: input.maxTokens },
      });
      return started.goal;
    }
    let current = goal;
    if (current.objective !== input.objective) {
      current = await updateObjective(host, current, input.objective);
    }
    if (current.status === "paused") {
      const resumed = await host.call<GoalResult>("goals.setStatus", {
        sessionId: current.sessionId,
        status: "active",
        expectedRevision: current.revision,
      });
      return resumed.goal ?? current;
    }
    return current;
  } catch (error) {
    // The run is already claimed: the goal record is bookkeeping the next turn
    // or the goal bar can recover, so this failure never fails the send.
    deps.logger.app("session", "warn", "session goal was not recorded for the goal run", {
      sessionId: input.sessionId,
      data: errorCode(error) ?? String(error),
    });
    return null;
  }
}

/**
 * Close the goal a finished Goal run carried.
 *
 * An open goal makes the composer carry it: while the session's durable goal is
 * active, an ordinary prompt keeps working it instead of dropping it. Closing
 * the goal when its run reached its last stage is what ends that stickiness, so
 * a finished goal never pulls every later message into Goal mode.
 *
 * Only the run the session still holds decides: a goal a later prompt replaced
 * is left alone.
 */
export async function closeGoalAfterRun(
  deps: GoalLandingDeps,
  input: { sessionId: string; runId: string },
): Promise<SessionGoal | null> {
  const host = deps.getHost();
  if (!host) return null;
  try {
    const { run } = await host.call<ModeRunResult>("modes.get", { sessionId: input.sessionId });
    if (!run || run.id !== input.runId || run.modeId !== "goal" || run.state !== "finished") return null;
    const { goal } = await host.call<GoalResult>("goals.get", { sessionId: input.sessionId });
    if (!goal || isSessionGoalClosed(goal.status)) return goal ?? null;
    const { goal: closed } = await host.call<GoalResult>("goals.setStatus", {
      sessionId: goal.sessionId,
      status: "achieved",
      expectedRevision: goal.revision,
    });
    return closed ?? goal;
  } catch (error) {
    // The run is closed either way; an unclosed goal only keeps the composer
    // carrying it, so this never fails the settle.
    deps.logger.app("session", "warn", "the finished goal run did not close the session goal", {
      sessionId: input.sessionId,
      data: errorCode(error) ?? String(error),
    });
    return null;
  }
}

/**
 * Pause the goal an intentionally stopped Goal run carried.
 *
 * Stop is the user saying "not this now". Leaving the goal `active` would keep
 * the composer carrying an objective nothing continues and the bar claiming
 * work that is not happening, so the goal moves to `paused` and the user can
 * lift it again. Only an active goal moves, only the run the session still
 * holds decides, and a failure here never fails the stop.
 */
export async function pauseGoalAfterStop(
  deps: GoalLandingDeps,
  input: { sessionId: string; run: ModeRunResult["run"] },
): Promise<SessionGoal | null> {
  const host = deps.getHost();
  const stopped = input.run;
  // Only the run this stop settled is this stop's decision.
  if (!host || !stopped || stopped.modeId !== "goal") return null;
  try {
    // Stopping closes the run for good and `modes.get` no longer returns it,
    // so an open run here is a different one the stop must not touch.
    const { run } = await host.call<ModeRunResult>("modes.get", { sessionId: input.sessionId });
    if (run && run.id !== stopped.id) return null;
    const { goal } = await host.call<GoalResult>("goals.get", { sessionId: input.sessionId });
    if (!goal || goal.status !== "active") return goal ?? null;
    const { goal: paused } = await host.call<GoalResult>("goals.setStatus", {
      sessionId: goal.sessionId,
      status: "paused",
      expectedRevision: goal.revision,
    });
    return paused ?? goal;
  } catch (error) {
    // The run stopped either way; an unpaused goal only keeps the bar claiming
    deps.logger.app("session", "warn", "the stopped goal run did not pause the session goal", {
      sessionId: input.sessionId,
      data: errorCode(error) ?? String(error),
    });
    return null;
  }
}
