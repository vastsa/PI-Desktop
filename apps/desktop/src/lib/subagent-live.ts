import type { SubagentLiveSummary } from "@pi-desktop/shared";

/** An unconfirmed outcome is a display state, never a new runtime status. */
export function liveSubagentOutcome(item: SubagentLiveSummary) {
  return item.issue === "outcome_unconfirmed" ? "unconfirmed" : item.status;
}

export function isSubagentRunning(item: SubagentLiveSummary): boolean {
  return liveSubagentOutcome(item) === "running";
}
