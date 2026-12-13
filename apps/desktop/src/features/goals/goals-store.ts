import { create } from "zustand";
import { isSessionGoalClosed, type SessionGoal } from "@pi-desktop/shared";

/**
 * The visible session's durable goal (issue #1995).
 *
 * Kept out of the central app store for the same reason the mode-run store is:
 * this state is pushed by the Host, has exactly one writer per session, and the
 * revision ordering rule below is the only thing that decides whether a value
 * is allowed to replace what is on screen.
 */
type GoalsState = {
  /** Last known goal per session; `null` means the session has none. */
  goals: Record<string, SessionGoal | null>;
};

export const useGoalsStore = create<GoalsState>(() => ({ goals: {} }));

/** Event and request counters per session, so a slower read cannot win. */
const goalEvents = new Map<string, number>();

function bump(sessionId: string): void {
  goalEvents.set(sessionId, (goalEvents.get(sessionId) ?? 0) + 1);
}

/** True when `next` may replace `current` for the same session. */
export function goalSupersedes(current: SessionGoal | null | undefined, next: SessionGoal | null): boolean {
  if (!current || !next) return true;
  if (current.sessionId !== next.sessionId) return true;
  return next.revision >= current.revision;
}

function writeGoal(sessionId: string, goal: SessionGoal | null): void {
  const current = useGoalsStore.getState().goals[sessionId];
  if (!goalSupersedes(current, goal)) return;
  useGoalsStore.setState((state) => ({ goals: { ...state.goals, [sessionId]: goal } }));
}

/** A pushed goal, or the answer of a start/update/setStatus call. */
export function applySessionGoal(sessionId: string, goal: SessionGoal | null): void {
  bump(sessionId);
  writeGoal(sessionId, goal);
}

/**
 * Load a session's goal. Any push or write that lands while the read is in
 * flight is newer than the answer, so the answer is dropped.
 */
export async function loadSessionGoal(
  sessionId: string,
  read: (sessionId: string) => Promise<SessionGoal | null>,
): Promise<void> {
  const seen = goalEvents.get(sessionId) ?? 0;
  const goal = await read(sessionId);
  if ((goalEvents.get(sessionId) ?? 0) !== seen) return;
  writeGoal(sessionId, goal);
}

export function sessionGoalFor(sessionId: string | null | undefined): SessionGoal | null {
  if (!sessionId) return null;
  return useGoalsStore.getState().goals[sessionId] ?? null;
}

/** A goal that may still change; a closed one offers no status control. */
export function openSessionGoal(sessionId: string | null | undefined): SessionGoal | null {
  const goal = sessionGoalFor(sessionId);
  return goal && !isSessionGoalClosed(goal.status) ? goal : null;
}
