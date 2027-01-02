export type SidebarSessionStatus =
  | "running"
  | "selected"
  | "completed"
  | "failed"
  | "asking"
  | "permission";
export type SidebarSessionOutcome = Extract<
  SidebarSessionStatus,
  "completed" | "failed"
>;

export { latestSessionOutcomes } from "@pi-desktop/shared";

export function sidebarSessionStatus({
  running,
  selected,
  outcome,
  hasPendingAsk,
  hasPendingPermission,
}: {
  running: boolean;
  selected: boolean;
  outcome?: "completed" | "failed";
  hasPendingAsk?: boolean;
  hasPendingPermission?: boolean;
}): SidebarSessionStatus | null {
  if (hasPendingPermission) return "permission";
  // The host turn is still open here, but only the user can move it forward.
  if (hasPendingAsk) return "asking";
  if (running) return "running";
  if (selected) return "selected";
  return outcome ?? null;
}

/** A live subagent keeps the row's running dot after the main turn ends. */
export function sidebarRowStatus(
  status: SidebarSessionStatus | null,
  hasRunningSubagent: boolean,
): SidebarSessionStatus | null {
  if (status === "permission" || status === "asking") return status;
  if (hasRunningSubagent) return "running";
  return status;
}
