import {
  IPC,
  type GoalChangedEvent,
  type GoalClearResult,
  type GoalResult,
  type GoalSetStatusRequest,
  type GoalStartRequest,
  type GoalUpdateRequest,
  type SessionGoal,
  type SessionGoalStatus,
} from "@pi-desktop/shared";

/**
 * The renderer's goal surface (issue #1995).
 *
 * host-core owns the persisted goal, its status machine and its counters.
 * Electron main forwards the five calls unchanged, so this module only sends
 * requests and narrows the shapes it reads back. A rejection keeps its
 * `GOAL_*` code as `code` so the bar can name it.
 */

export type GoalsApiError = Error & { code?: string; details?: unknown };

const STATUSES: readonly SessionGoalStatus[] = ["active", "paused", "achieved", "abandoned"];

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const bridge = window.piDesktop;
  if (!bridge?.invoke) throw new Error("piDesktop preload bridge unavailable");
  const result = await bridge.invoke<T>(channel, ...args);
  if (!result.ok) {
    throw Object.assign(new Error(result.error.message), {
      code: result.error.code,
      details: result.error.details,
    }) as GoalsApiError;
  }
  return result.data;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function limit(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

/**
 * A goal payload must carry the identity, status and revision the bar acts on.
 * The counters and nullable fields are defaulted rather than refused: an older
 * Host that did not report one must not hide a goal the user has.
 */
export function parseSessionGoal(value: unknown): SessionGoal | null {
  const goal = record(value);
  if (
    !goal ||
    typeof goal.sessionId !== "string" ||
    !goal.sessionId ||
    typeof goal.objective !== "string" ||
    typeof goal.revision !== "number" ||
    !STATUSES.includes(goal.status as SessionGoalStatus)
  ) {
    return null;
  }
  // `...goal` keeps wire fields this surface does not interpret (a checkpoint
  // note, for one) travelling unchanged, so adding one to the Host never needs
  // a rename here; every field the bar acts on is normalized below.
  return {
    ...goal,
    sessionId: goal.sessionId,
    objective: goal.objective,
    acceptance: typeof goal.acceptance === "string" && goal.acceptance.trim() ? goal.acceptance : null,
    acceptanceRevision: count(goal.acceptanceRevision) || 1,
    status: goal.status as SessionGoalStatus,
    revision: goal.revision,
    maxTurns: limit(goal.maxTurns),
    maxTokens: limit(goal.maxTokens),
    turnsUsed: count(goal.turnsUsed),
    tokensUsed: count(goal.tokensUsed),
    elapsedMs: count(goal.elapsedMs),
    nextDueAt: typeof goal.nextDueAt === "number" && Number.isFinite(goal.nextDueAt) ? goal.nextDueAt : null,
    lastRunId: typeof goal.lastRunId === "string" && goal.lastRunId ? goal.lastRunId : null,
    createdAt: typeof goal.createdAt === "string" ? goal.createdAt : "",
    updatedAt: typeof goal.updatedAt === "string" ? goal.updatedAt : "",
  } as SessionGoal;
}

/** `goals.get` / `goals.start` / `goals.update` / `goals.setStatus` answer. */
function parseGoalResult(value: unknown): SessionGoal | null {
  const answer = record(value);
  return answer ? parseSessionGoal(answer.goal) : null;
}

/** A pushed `goals.changed`; `goal: null` means the session has none. */
export function parseGoalChangedEvent(value: unknown): GoalChangedEvent | null {
  const event = record(value);
  if (!event || typeof event.sessionId !== "string" || !event.sessionId) return null;
  if (event.goal === null || event.goal === undefined) return { sessionId: event.sessionId, goal: null };
  const goal = parseSessionGoal(event.goal);
  return goal ? { sessionId: event.sessionId, goal } : null;
}

export const goalsApi = {
  get: (sessionId: string) => invoke<GoalResult>(IPC.invoke.goalsGet, sessionId).then(parseGoalResult),
  start: (request: GoalStartRequest) =>
    invoke<GoalResult>(IPC.invoke.goalsStart, request).then(parseGoalResult),
  update: (request: GoalUpdateRequest) =>
    invoke<GoalResult>(IPC.invoke.goalsUpdate, request).then(parseGoalResult),
  setStatus: (request: GoalSetStatusRequest) =>
    invoke<GoalResult>(IPC.invoke.goalsSetStatus, request).then(parseGoalResult),
  clear: (sessionId: string) => invoke<GoalClearResult>(IPC.invoke.goalsClear, sessionId),
  onChanged: (listener: (event: GoalChangedEvent) => void): (() => void) => {
    const bridge = window.piDesktop;
    if (!bridge?.on) return () => undefined;
    return bridge.on(IPC.event.goalsChanged, (payload) => {
      const event = parseGoalChangedEvent(payload);
      if (event) listener(event);
    });
  },
};
