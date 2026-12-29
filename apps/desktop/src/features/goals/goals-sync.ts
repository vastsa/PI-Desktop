import type { SessionGoal } from "@pi-desktop/shared";
import { goalsApi } from "./goals-api";
import { applySessionGoal, loadSessionGoal } from "./goals-store";

/**
 * Wiring between the goal IPC event and the goals store (issue #1995).
 *
 * The bar reads the store; this module is the only place that writes it from
 * the network, so "which value wins" is decided once (see `goals-store`).
 */

/** A pushed `goals.changed`, or the answer of a call the bar made. */
export function applyGoalUpdate(sessionId: string, goal: SessionGoal | null): void {
  applySessionGoal(sessionId, goal);
}

/** Read one session's goal; remote sessions have no local goal record (v1). */
export function refreshSessionGoal(sessionId: string): Promise<void> {
  if (sessionId.startsWith("remote:")) return Promise.resolve();
  return loadSessionGoal(sessionId, goalsApi.get);
}

/** Follow `goals.changed` until disposed. */
export function startGoalsSync(): () => void {
  return goalsApi.onChanged((event) => applyGoalUpdate(event.sessionId, event.goal));
}
