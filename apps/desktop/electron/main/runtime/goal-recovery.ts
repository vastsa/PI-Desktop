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
 * The resume path is the exception. A Stop closes a goal's run for good, so
 * `resumeGoalSession` — what the user's own Resume calls — may meet an active
 * goal with neither a run nor a deadline; arming that one would only produce a
 * dispatch the tick cannot run. It restores the run first
 * (`runtime/goal-restore`) and only then arms the deadline. The sweep and the
 * tick stay arming-only.
 *
 * Nothing here changes a goal's status, its objective or its counters, and no
 * session is touched whose goal is not active. An unrecoverable goal is
 * reported and left to the user rather than paused or silently retried,
 * because pausing it would hide a run this module is not allowed to invent.
 */
import type { GoalResult, ModeRunResult, SessionGoal } from "@pi-desktop/shared";
import type { GoalRestoreOutcome } from "./goal-restore";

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

/** Why an open run cannot carry the goal; `null` when it can. */
function blockerFor(run: ModeRunResult["run"]): string | null {
  if (!run || run.modeId !== GOAL_MODE_ID) {
    return run
      ? `the session's open run is ${run.modeId}, not the Goal mode`
      : "the session has no open run to carry the goal";
  }
  if (!RECOVERABLE_RUN_STATES.has(run.state)) return `the goal run is ${run.state}`;
  return null;
}

async function runBlocker(host: Host, sessionId: string): Promise<string | null> {
  const { run } = await host.call<ModeRunResult>("modes.get", { sessionId });
  return blockerFor(run);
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

/**
 * Restores the run a resumed goal needs. The resume path supplies it; without
 * one, a goal whose run a Stop closed can only be reported, not continued.
 */
export type GoalRestoreHook = (input: {
  sessionId: string;
  goal?: SessionGoal | null;
}) => Promise<GoalRestoreOutcome>;

export type GoalSessionResume = { armed: boolean; restored: boolean; reason?: string };

/** Keeps an absent reason out of the outcome the caller reads and logs. */
function withReason(outcome: { armed: boolean; restored: boolean }, reason?: string): GoalSessionResume {
  return reason === undefined ? { ...outcome } : { ...outcome, reason };
}

/**
 * Continue the goal the user just resumed, from its own durable record.
 *
 * A Stop closes the goal's run for good and a status change clears its
 * deadline, so the resume path can meet an active goal that has neither: the
 * run is restored before the deadline that lets the tick continue it is armed.
 * A goal that still holds a run — a pause, or a deadline the last checkpoint
 * left — is only armed, and a goal whose budget is spent or whose run cannot
 * carry it is reported and left to the user.
 *
 * `current` is the goal a caller already read; without it the goal is fetched.
 * Nothing here changes a goal's status, its objective or its counters.
 */
export async function resumeGoalSession(
  deps: { getHost: () => Host | null; restore?: GoalRestoreHook },
  input: { sessionId: string; current?: SessionGoal | null },
): Promise<GoalSessionResume> {
  const host = deps.getHost();
  if (!host) return { armed: false, restored: false, reason: "the host is unavailable" };
  const goal = input.current ?? (await host.call<GoalResult>("goals.get", { sessionId: input.sessionId })).goal;
  if (!goal || goal.status !== "active") return { armed: false, restored: false, reason: "the goal is not active" };
  // An existing deadline belongs to the tick: re-arming it would dispatch the
  // goal earlier than the last checkpoint intended.
  if (goal.nextDueAt !== null) return { armed: false, restored: false };
  if (goalBudgetSpent(goal)) return { armed: false, restored: false, reason: "the goal spent its budget" };
  const { run } = await host.call<ModeRunResult>("modes.get", { sessionId: input.sessionId });
  if (!run && deps.restore) {
    const restored = await deps.restore({ sessionId: input.sessionId, goal });
    if (restored.dispatched) return { armed: true, restored: true };
    if (restored.retriable) {
      // The goal has a run again but nothing may claim it yet — a busy
      // session, most likely — so the deadline stays alive and the tick
      // continues it instead of the resume reporting the goal as lost.
      const armed = await armGoalDeadline(host, input.sessionId, goal);
      return withReason({ armed: armed.armed, restored: true }, restored.reason);
    }
    return withReason({ armed: false, restored: restored.restored }, restored.reason);
  }
  const blocker = blockerFor(run);
  if (blocker) return { armed: false, restored: false, reason: blocker };
  const armed = await armGoalDeadline(host, input.sessionId, goal);
  return withReason({ armed: armed.armed, restored: false }, armed.reason);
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