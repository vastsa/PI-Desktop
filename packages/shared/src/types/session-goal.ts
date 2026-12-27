/**
 * Wire types for the durable autonomous goal of a session (issue #1995).
 * host-core owns the goal record, its status machine and its usage counters;
 * every other layer only reads these shapes or calls the `goals.*` Host RPCs
 * with them.
 */

import type { ModeRun } from "./mode-runs.js";
/** `active` and `paused` may still run; `achieved` and `abandoned` are final. */
export type SessionGoalStatus = "active" | "paused" | "achieved" | "abandoned";

export const SESSION_GOAL_CLOSED_STATUSES: readonly SessionGoalStatus[] = ["achieved", "abandoned"];

export function isSessionGoalClosed(status: SessionGoalStatus): boolean {
  return SESSION_GOAL_CLOSED_STATUSES.includes(status);
}

/**
 * The session's persisted goal. Nullable fields are always present so a client
 * never confuses "cleared" with "not versioned by this Host".
 */
export type SessionGoal = {
  sessionId: string;
  objective: string;
  acceptance: string | null;
  acceptanceRevision: number;
  status: SessionGoalStatus;
  /** Compare-and-swap token; every committed change bumps it. */
  revision: number;
  maxTurns: number | null;
  maxTokens: number | null;
  turnsUsed: number;
  tokensUsed: number;
  elapsedMs: number;
  /** Epoch ms after which the Host may resume the goal; null means never. */
  nextDueAt: number | null;
  /** Opaque checkpoint identity; independent of metadata edits. */
  dueId?: string | null;
  /** The staged-mode run that last carried this goal. */
  lastRunId: string | null;
  /** What the most recent checkpoint reported; null when none was written. */
  lastNote: string | null;
  createdAt: string;
  updatedAt: string;
};

/** `goals.get` / `goals.clear`. */
export type GoalSessionRequest = { sessionId: string };

/** `goals.get` answer. */
export type GoalResult = { goal: SessionGoal | null };

/** Goal budget; `null` is unlimited. Same range as a mode run budget. */
export type GoalBudget = { maxTurns: number | null; maxTokens: number | null };

/** `goals.start`. A replaced goal keeps a monotonic revision. */
export type GoalStartRequest = {
  sessionId: string;
  objective: string;
  acceptance?: string | null;
  budget?: GoalBudget;
};

/**
 * `goals.update`: only the fields present are written. An explicit `null`
 * clears a nullable field; an omitted field is left alone.
 */
export type GoalUpdateRequest = {
  sessionId: string;
  expectedRevision: number;
  objective?: string;
  acceptance?: string | null;
  maxTurns?: number | null;
  maxTokens?: number | null;
};

/** The idle run returned by a manual Goal resume, before any turn claims it. */
export type ResumedGoalRun = Pick<ModeRun, "id" | "revision">;

/** `goals.setStatus`. `achieved` and `abandoned` are final. */
export type GoalSetStatusRequest = {
  sessionId: string;
  /** Host-only condition for restoring Pause after failed admission. */
  expectedIdleRun?: ResumedGoalRun;
  status: SessionGoalStatus;
  expectedRevision: number;
  expectedDue?: GoalDueSnapshot;
};

/**
 * `goals.setStatus` answer. `continue` is true when the Host resumed the
 * goal's run and no turn holds it: the same change cleared the goal's
 * deadline, so Main has to start the next turn, as it does for
 * `modes.control`. An older Host omits it.
 */
export type GoalSetStatusResult = GoalResult & {
  continue?: boolean;
  resumedRun?: ResumedGoalRun | null;
};

/** `goals.changed` payload; `goal` is null once the session has none. */
export type GoalChangedEvent = { sessionId: string; goal: SessionGoal | null };

/** `goals.clear` answer. */
export type GoalClearResult = { ok: true };

/**
 * `goals.checkpoint`: the model reports progress and stops this turn. With
 * `resumeInMinutes` the Host resumes the goal on its own after that delay;
 * without it the goal waits for the user.
 */
export type GoalCheckpointRequest = {
  sessionId: string;
  runId: string;
  /** The turn currently holding the run's claim; the Host checks it. */
  turnId: string;
  /** What this turn got done; stored as the goal's `lastNote` when given. */
  note?: string;
  /** 1..1440. The only way the Host learns when to come back. */
  resumeInMinutes?: number;
};

/** `goals.checkpoint` answer: the settled goal and the run it paused. */
export type GoalCheckpointResult = { goal: SessionGoal; run: ModeRun };

/** `goals.setNextDue`: schedule (`number`) or cancel (`null`) a resumption. */
export type GoalSetNextDueRequest = {
  sessionId: string;
  nextDueAt: number | null;
  expectedDue?: GoalDueSnapshot;
};

/** A deadline and its carrying run can change independently of the revision. */
export type GoalDueSnapshot = {
  revision: number;
  nextDueAt: number;
  dueId: string;
  lastRunId: string | null;
};

/** `goals.resumeDue` checks the polled checkpoint before resuming its idle run. */
export type GoalResumeDueRequest = { sessionId: string; expectedDue: GoalDueSnapshot };
export type GoalResumeDueResult = { continue: boolean };

/** `goals.due`: active goals whose resumption is due now. */
export type GoalDueResult = { goals: SessionGoal[] };
