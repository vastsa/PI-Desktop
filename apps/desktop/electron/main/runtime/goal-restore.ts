/**
 * Restoring the run a resumed goal needs (issue #1995).
 *
 * A Stop closes its Goal run for good: `stopped` is not an open state, so the
 * Host refuses to resume it (`MODE_RUN_CLOSED`) and `modes.get` no longer
 * returns it at all. The goal itself survives — its objective, acceptance,
 * counters and revision are the session's durable record — but nothing is left
 * carrying it, and arming a deadline for a goal no run holds only produces a
 * dispatch the tick must fail. Resuming the chat therefore has to give the goal
 * a run again before it can continue.
 *
 * This is the only place that starts a run on a goal's behalf, and it never
 * touches the goal: the objective, the budget and the counters stay exactly
 * where the Host keeps them, so a restored run continues the same goal instead
 * of starting a new one. The working context is already durable — the session
 * transcript, the goal artifacts and the stage brief — so the continuation
 * picks the objective up where the previous run left it.
 */
import { randomUUID } from "node:crypto";
import type {
  GoalResult,
  ModeDefinition,
  ModeRunResult,
  ModeSettleResult,
  SessionGoal,
} from "@pi-desktop/shared";

/** The builtin Goal mode id; only its runs carry a goal. */
const GOAL_MODE_ID = "goal";

/**
 * Model-facing content of a restored run's first turn. The stage brief carries
 * the stage; this only tells the model that a stopped goal is being continued
 * rather than started over, and that the earlier runs' artifacts hold their
 * progress.
 */
export const GOAL_RESTORE_CONTENT =
  "The goal was resumed after the session stopped or paused. Continue the objective from the goal artifacts under .pi/goals/ and the stage brief, picking up where the previous run left off.";

/**
 * Failures another attempt may fix: the session, not the goal, is in the way.
 * `MODE_RUN_ACTIVE` belongs here because a run may have opened between the
 * check and the start.
 */
const RETRIABLE_ERRORS = new Set([
  "MODE_RUN_ACTIVE",
  "MODE_REVISION_CONFLICT",
  "AGENT_BUSY",
  "HOST_UNAVAILABLE",
  "AGENT_UNAVAILABLE",
]);

type Host = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

export type GoalRestoreOutcome = {
  /** Whether a Goal run is now open for the goal. */
  restored: boolean;
  /** Whether the restored run was handed a turn to continue with. */
  dispatched: boolean;
  /** Whether another attempt — a tick, or the user — may succeed. */
  retriable: boolean;
  /** Why the run is still not working the goal. */
  reason?: string;
};

export type GoalRestoreDeps = {
  getHost: () => Host | null;
  /** The Goal mode definition a restored run executes. */
  goalDefinition: () => Promise<ModeDefinition | undefined>;
  /**
   * Starts the Host-origin turn that continues the restored run. The caller
   * supplies the model-facing content (`GOAL_RESTORE_CONTENT`).
   */
  startContinuation: (sessionId: string) => Promise<unknown>;
  report: (message: string, data?: string) => void;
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

function outcome(
  restored: boolean,
  dispatched: boolean,
  retriable: boolean,
  reason?: string,
): GoalRestoreOutcome {
  return { restored, dispatched, retriable, ...(reason === undefined ? {} : { reason }) };
}

/**
 * Start the Goal run a resumed goal needs and hand it a turn.
 *
 * The run is started with the goal's own objective and a turn id nothing will
 * ever execute, then settled as aborted: that releases the claim the start took
 * and leaves the run open, which is the only state a Host continuation may
 * claim. Resuming it is what makes the run claimable again, and the continuation
 * is the ordinary Agent Host admission — a busy session simply declines.
 *
 * A goal that is not active, one that already has a run, and a session whose
 * Goal mode is not staged are all reported back; nothing here changes a goal's
 * status, its deadline or its counters.
 */
export async function restoreGoalRun(
  deps: GoalRestoreDeps,
  input: { sessionId: string; goal?: SessionGoal | null },
): Promise<GoalRestoreOutcome> {
  const host = deps.getHost();
  if (!host) return outcome(false, false, true, "the host is unavailable");
  let goal = input.goal ?? null;
  if (!goal) {
    const { goal: read } = await host.call<GoalResult>("goals.get", { sessionId: input.sessionId });
    goal = read ?? null;
  }
  if (!goal) return outcome(false, false, false, "the session has no goal");
  if (goal.status !== "active") return outcome(false, false, false, "the goal is not active");
  const { run: open } = await host.call<ModeRunResult>("modes.get", { sessionId: input.sessionId });
  if (open) {
    const carriesGoal = open.modeId === GOAL_MODE_ID;
    return outcome(
      carriesGoal,
      false,
      carriesGoal,
      carriesGoal
        ? "the goal run is still open"
        : `the session's open run is ${open.modeId}, not the Goal mode`,
    );
  }
  const definition = await deps.goalDefinition();
  if (!definition || definition.stages.length === 0) {
    return outcome(false, false, false, "the Goal mode is not staged");
  }
  // Nothing executes this turn: the start claims one, and the settle below
  // releases it again so the continuation can claim the run instead.
  const claimTurnId = randomUUID();
  const claim = await host.call<{ claimed: boolean; run?: { id: string } }>("modes.startGoal", {
    sessionId: input.sessionId,
    // The goal's objective is what the restored run works on, not a new ask.
    input: goal.objective,
    turnId: claimTurnId,
    modeSnapshot: definition,
  });
  if (!claim.claimed || !claim.run) {
    return outcome(false, false, true, "the Host refused to start the goal run");
  }
  const runId = claim.run.id;
  try {
    const settled = await host.call<ModeSettleResult>("modes.settleTurn", {
      sessionId: input.sessionId,
      runId,
      turnId: claimTurnId,
      tokens: 0,
      outcome: "aborted",
    });
    const settledRun = settled.run;
    if (!settledRun || settledRun.id !== runId) {
      return outcome(true, false, false, `the restored goal run ${runId} is gone`);
    }
    // The aborted claim leaves the run paused, and only a running run accepts a
    // Host continuation, so the restored run is resumed before it is dispatched.
    if (settledRun.state !== "running") {
      await host.call("modes.control", {
        sessionId: input.sessionId,
        runId: settledRun.id,
        expectedRevision: settledRun.revision,
        action: "resume",
      });
    }
  } catch (error) {
    const code = errorCode(error);
    deps.report("the resumed goal run could not be prepared", `${input.sessionId}: ${String(error)}`);
    return outcome(
      true,
      false,
      RETRIABLE_ERRORS.has(code ?? ""),
      `the restored run could not be prepared: ${code ?? String(error)}`,
    );
  }
  try {
    await deps.startContinuation(input.sessionId);
  } catch (error) {
    const code = errorCode(error);
    // The run is restored either way; a session that is busy continues it from
    // the tick that finds it open, so this is not a failure to report as final.
    deps.report("the restored goal run was not dispatched", `${input.sessionId}: ${String(error)}`);
    return outcome(
      true,
      false,
      RETRIABLE_ERRORS.has(code ?? ""),
      `the restored run was not dispatched: ${code ?? String(error)}`,
    );
  }
  return outcome(true, true, false);
}