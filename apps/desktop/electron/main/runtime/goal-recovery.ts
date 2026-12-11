/**
 * Goal restart recovery and deadline re-arming.
 *
 * host-core persists both the goal and its mode run, so an app restart leaves
 * an active goal behind with whatever deadline its last checkpoint wrote. A
 * checkpoint without a window, or a crash before the dispatch cleared it,
 * leaves `nextDueAt` null and no timer exists to wake the goal: nothing would
 * ever continue it. The scheduled runner calls this sweep at launch and again on
 * its own throttled tick, so a goal that loses its deadline mid-session is armed
 * too: for every session that still holds an active goal without one, it re-arms
 * the Host's existing due list and the tick that follows dispatches it.
 *
 * The same rule covers the transition the sweep cannot see. `goals.setStatus`
 * clears a pending resumption on every status change, so lifting a goal out of
 * `paused` leaves it active, its run resumed and no deadline anywhere; the due
 * list only returns active goals that carry one. `armGoalDeadline` is what the
 * resume path calls to close that gap, under exactly the same guards.
 *
 * Neither path creates a run, changes a goal's status or touches a session
 * whose goal is not active or whose run cannot carry the goal. An
 * unrecoverable goal is reported and left to the user rather than paused or
 * silently retried, because pausing it here would hide a run this sweep is not
 * allowed to recreate.
 */
import type { GoalResult, ModeRunResult, SessionGoal } from "@pi-desktop/shared";

/** The builtin Goal mode id; only its runs carry a goal. */
const GOAL_MODE_ID = "goal";

/** States a restarted goal can still be carried by. */
const RECOVERABLE_RUN_STATES = new Set(["running", "waiting", "paused"]);

type Host = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

export type GoalRecoveryReport = {
  /** Sessions whose deadline this sweep armed; the tick dispatches them. */
  recovered: string[];
  /** Active goals the sweep must not touch, with why. */
  unrecoverable: Array<{ sessionId: string; reason: string }>;
};

export type GoalRecovery = { sweep: () => Promise<GoalRecoveryReport> };

/** Whether the goal already consumed the budget another turn would need. */
export function goalBudgetSpent(goal: SessionGoal): boolean {
  if (typeof goal.maxTurns === "number" && goal.turnsUsed >= goal.maxTurns) return true;
  return typeof goal.maxTokens === "number" && goal.tokensUsed >= goal.maxTokens;
}

/** Why the session's open run cannot carry the goal; `null` when it can. */
async function runBlocker(host: Host, sessionId: string): Promise<string | null> {
  const { run } = await host.call<ModeRunResult>("modes.get", { sessionId });
  if (!run || run.modeId !== GOAL_MODE_ID) {
    return run
      ? `the session's open run is ${run.modeId}, not the Goal mode`
      : "the session has no open run to carry the goal";
  }
  if (!RECOVERABLE_RUN_STATES.has(run.state)) {
    return `the goal run is ${run.state}`;
  }
  return null;
}

export type GoalArmOutcome = { armed: boolean; reason?: string };

/**
 * Arm a deadline for an active goal the Host left without one.
 *
 * `current` is the goal a caller already read; without it the goal is fetched.
 * Due now, so the next tick of the existing runner picks it up; a dispatch
 * that cannot start yet fails retriable and the tick keeps the deadline. The
 * goal is never resumed, created or status-changed here.
 */
export async function armGoalDeadline(
  host: Host,
  sessionId: string,
  current?: SessionGoal | null,
): Promise<GoalArmOutcome> {
  const goal = current ?? (await host.call<GoalResult>("goals.get", { sessionId })).goal;
  if (!goal || goal.status !== "active") return { armed: false, reason: "the goal is not active" };
  // An existing deadline belongs to whoever set it: moving it could dispatch
  // the goal earlier than the last checkpoint intended.
  if (goal.nextDueAt !== null) return { armed: false, reason: "the goal already has a deadline" };
  if (goalBudgetSpent(goal)) return { armed: false, reason: "the goal spent its budget" };
  const blocker = await runBlocker(host, sessionId);
  if (blocker) return { armed: false, reason: blocker };
  // A turn already working the goal continues it; a second timer would only
  // make the tick reject its own dispatch.
  const { run } = await host.call<ModeRunResult>("modes.get", { sessionId });
  if (run?.activeTurnId) return { armed: false, reason: "a turn is already working the goal" };
  await host.call("goals.setNextDue", { sessionId, nextDueAt: Date.now() });
  return { armed: true };
}

/** `null` when there is nothing to do, `"recovered"` when the deadline was armed. */
async function recoverSession(host: Host, sessionId: string): Promise<string | null> {
  const { goal } = await host.call<GoalResult>("goals.get", { sessionId });
  if (!goal || goal.status !== "active") return null;
  // An existing deadline belongs to the tick: re-arming it would move the
  // delay the last checkpoint chose and could dispatch the goal early.
  if (goal.nextDueAt !== null) return null;
  if (goalBudgetSpent(goal)) return "the goal spent its budget";
  const blocker = await runBlocker(host, sessionId);
  if (blocker) return blocker;
  await host.call("goals.setNextDue", { sessionId, nextDueAt: Date.now() });
  return "recovered";
}

export function createGoalRecovery(options: {
  getHost: () => Host | null;
  report: (message: string, data?: string) => void;
  isQuitting: () => boolean;
}): GoalRecovery {
  return {
    async sweep(): Promise<GoalRecoveryReport> {
      const recovered: string[] = [];
      const unrecoverable: Array<{ sessionId: string; reason: string }> = [];
      const host = options.getHost();
      if (!host || options.isQuitting()) return { recovered, unrecoverable };
      let sessionIds: string[] = [];
      try {
        const listed = await host.call<{ sessions?: Array<{ id?: unknown }> }>("session.list");
        sessionIds = (listed.sessions ?? [])
          .map((session) => session.id)
          .filter((id): id is string => typeof id === "string" && id.length > 0);
      } catch (error) {
        // Without the session list there is nothing to sweep; the goals stay
        // as they are and the user can still resume one by hand.
        options.report("goal recovery could not list sessions", String(error));
        return { recovered, unrecoverable };
      }
      for (const sessionId of sessionIds) {
        if (options.isQuitting() || options.getHost() !== host) break;
        try {
          const outcome = await recoverSession(host, sessionId);
          if (outcome === "recovered") recovered.push(sessionId);
          else if (outcome) unrecoverable.push({ sessionId, reason: outcome });
        } catch (error) {
          // One unreadable session must not abandon the rest of the sweep.
          options.report("goal recovery failed for a session", `${sessionId}: ${String(error)}`);
        }
      }
      return { recovered, unrecoverable };
    },
  };
}