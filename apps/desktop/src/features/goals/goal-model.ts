import {
  isSessionGoalClosed,
  type GoalUpdateRequest,
  type SessionGoal,
  type SessionGoalStatus,
} from "@pi-desktop/shared";

/**
 * Presentation rules for the session's durable goal (issue #1995).
 *
 * host-core owns the goal's status machine and counters; these helpers only
 * decide what the composer's goal bar says and which controls it offers for a
 * given goal snapshot, so the component stays markup.
 */

export const GOAL_STATUS_LABEL_KEYS: Record<SessionGoalStatus, string> = {
  active: "goalBar.status.active",
  paused: "goalBar.status.paused",
  achieved: "goalBar.status.achieved",
  abandoned: "goalBar.status.abandoned",
};

/** Goal budget ranges: the Host's own bounds, so the form cannot send a value it refuses. */
export const GOAL_BUDGET_LIMITS = { maxTurns: 10_000, minTokens: 0, maxTokens: Number.MAX_SAFE_INTEGER } as const;

/**
 * One budget field as typed: empty is unlimited (`null`), a whole number in
 * range is the limit, anything else is `undefined` (invalid).
 */
export function parseGoalBudgetField(text: string, field: "maxTurns" | "maxTokens"): number | null | undefined {
  const value = text.trim();
  if (!value) return null;
  if (!/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) return undefined;
  if (field === "maxTurns") return number >= 1 && number <= GOAL_BUDGET_LIMITS.maxTurns ? number : undefined;
  return number >= GOAL_BUDGET_LIMITS.minTokens && number <= GOAL_BUDGET_LIMITS.maxTokens ? number : undefined;
}

export function goalBudgetFieldText(value: number | null | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

export type GoalControls = {
  /** `active` → pause. */
  pause: boolean;
  /** `paused` → resume. */
  resume: boolean;
  /** Edit the objective, the acceptance criteria and the budget. */
  edit: boolean;
  /** Clear the record (always offered; a closed goal needs no other action). */
  clear: boolean;
  /** Show the details and the evidence note. */
  expand: boolean;
};

/** A closed goal is final: it keeps its status and can only be cleared. */
export function goalControls(goal: Pick<SessionGoal, "status">): GoalControls {
  const closed = isSessionGoalClosed(goal.status);
  return {
    pause: goal.status === "active",
    resume: goal.status === "paused",
    edit: !closed,
    clear: true,
    expand: !closed,
  };
}

/** `turns_used`, or `used/max` once the goal has a turn budget. */
export function goalTurns(goal: Pick<SessionGoal, "turnsUsed" | "maxTurns">): { used: number; max: number | null } {
  return { used: goal.turnsUsed, max: goal.maxTurns };
}

export type GoalDraft = { objective: string; acceptance: string; maxTurns: string; maxTokens: string };

export function goalDraft(goal: Pick<SessionGoal, "objective" | "acceptance" | "maxTurns" | "maxTokens">): GoalDraft {
  return {
    objective: goal.objective,
    acceptance: goal.acceptance ?? "",
    maxTurns: goalBudgetFieldText(goal.maxTurns),
    maxTokens: goalBudgetFieldText(goal.maxTokens),
  };
}

/**
 * The `goals.update` request for an edited draft: only changed fields are sent,
 * and an emptied acceptance or budget is sent as `null` so the Host clears it.
 * Returns `"invalid"` for an empty objective or an out-of-range budget, and
 * `null` when nothing changed.
 */
export function goalUpdateRequest(
  goal: SessionGoal,
  draft: GoalDraft,
): GoalUpdateRequest | "invalid" | null {
  const objective = draft.objective.trim();
  const acceptance = draft.acceptance.trim();
  const maxTurns = parseGoalBudgetField(draft.maxTurns, "maxTurns");
  const maxTokens = parseGoalBudgetField(draft.maxTokens, "maxTokens");
  if (!objective || maxTurns === undefined || maxTokens === undefined) return "invalid";
  const request: GoalUpdateRequest = { sessionId: goal.sessionId, expectedRevision: goal.revision };
  if (objective !== goal.objective) request.objective = objective;
  if (acceptance !== (goal.acceptance ?? "").trim()) request.acceptance = acceptance || null;
  if (maxTurns !== goal.maxTurns) request.maxTurns = maxTurns;
  if (maxTokens !== goal.maxTokens) request.maxTokens = maxTokens;
  const changed =
    request.objective !== undefined ||
    request.acceptance !== undefined ||
    request.maxTurns !== undefined ||
    request.maxTokens !== undefined;
  return changed ? request : null;
}

const GOAL_ERROR_KEYS: Record<string, string> = {
  GOAL_REVISION_CONFLICT: "goalBar.errors.conflict",
  GOAL_NOT_FOUND: "goalBar.errors.notFound",
  GOAL_SESSION_NOT_FOUND: "goalBar.errors.sessionNotFound",
  GOAL_ACTIVE_EXISTS: "goalBar.errors.activeExists",
  GOAL_CLOSED: "goalBar.errors.closed",
  GOAL_INVALID_ARGUMENT: "goalBar.errors.invalid",
  GOAL_REVISION_OVERFLOW: "goalBar.errors.overflow",
  GOAL_RUN_NOT_FOUND: "goalBar.errors.runNotFound",
};

/** Every key the bar can render from a `GOAL_*` failure. */
export const GOAL_ERROR_MESSAGE_KEYS: readonly string[] = Object.values(GOAL_ERROR_KEYS);

export function goalErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = error as { code?: unknown; errorCode?: unknown };
  const code = typeof value.code === "string" ? value.code : value.errorCode;
  return typeof code === "string" ? code : undefined;
}

/**
 * User-facing text for a goal failure: a known `GOAL_*` code is named in the
 * user's language, anything else keeps the message the Host sent.
 */
export function goalErrorMessage(t: (key: string) => string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = goalErrorCode(error);
  const key = code ? GOAL_ERROR_KEYS[code] : undefined;
  return key ? t(key) : message;
}

/** The conflict the bar answers with a reload hint. */
export function isGoalConflict(error: unknown): boolean {
  return goalErrorCode(error) === "GOAL_REVISION_CONFLICT";
}
